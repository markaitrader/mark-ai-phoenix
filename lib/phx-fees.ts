/**
 * The Phoenix fee book: Mark's builder fee (Flight) per fill on a customer's Phoenix account, and the check against what arrived on the
 * builder's own Phoenix trader account. PURE: no network, no database. The wiring is lib/phx-fees-io.ts.
 *
 * How Flight pays (docs.phoenix.trade/builder-codes): a market order (and the part of a limit order that crosses at placement) pays the builder
 * DIRECTLY in the same transaction; a resting limit fill and every conditional fill (stop, take profit) is PENDING: Phoenix sends it the next day
 * as an escrow request to the builder's trader account, and the builder authority must claim it (the owner does that by hand on flight.phoenix.trade,
 * no key on the server). Phoenix shows no builder fee per fill, so every row is the EXPECTED fee (notional x bps); builder_fee stays 0.
 *
 * Which fills are Mark's: his market orders carry his client order id (HMAC per trader and call, lib/phxexec-io.ts). Conditional orders carry
 * no client id, so a conditional fill without an id is counted as Mark's only while Mark has an open part on that coin on the other side, and
 * never for more than that part (the same rule as markPartFromHistory). Everything else (the customer's own trades and stops) is never booked.
 */
import { createHash } from "node:crypto";
import { PHX_COND_FILL, parsePhxClientOrderId, phxRowSubaccount } from "./phx-ids.js";

export type PhxFeePath = "direct" | "pending";
export type PhxFeeRow = {
  account: string; follower_id: number; network: "solana"; exchange: "phoenix"; tid: string; oid: number; call_id: number | null;
  coin: string; dir: string; time: string; px: number; sz: number; notional: number;
  builder_fee: number; exchange_fee: number; expected_fee: number; status: "expected"; fee_path: PhxFeePath;
  /** how the fill was known as Mark's: his client order id (tagged), or an untagged conditional fill against his open part, capped at it (inferred) */
  attribution: PhxAttribution;
};
export type PhxAttribution = "tagged" | "inferred";
/**
 * skipped: rows that could not be read (counted, with a warning). notMark: the customer's own stop / take profit fills (no open part of Mark's on that
 * coin, nothing unreadable in this history): never booked, no warning. otherSubaccounts: rows of the customer's isolated subaccounts (never Mark's).
 */
export type PhxBookResult = { rows: PhxFeeRow[]; skipped: number; waiting: number; notMark: number; otherSubaccounts: number; warnings: string[] };

/** Pending fees above this (USDC) are worth a note any day of the week. */
export const PHX_PENDING_NOTE_USD = 25;
/** Fills younger than this are not compared with what arrived yet (pending fees come the next day). */
export const PHX_ARRIVAL_LAG_MS = 48 * 3_600_000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
const safeKey = (v: unknown): number => { const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN; return Number.isSafeInteger(n) && n >= 0 ? n : NaN; };
/** An order that will not fill any more (only then is its resting part booked: its fill size is final). */
const FINAL = /^(cancel|filled|expired|closed|done|executed|rejected|triggered)/i;
/** A stable 63-bit key for one part of one history row (the table's tid is a bigint, unique per account). */
const tidOf = (key: string): string => (BigInt("0x" + createHash("sha256").update(key).digest("hex").slice(0, 16)) & 0x7fffffffffffffffn).toString();

type Parsed = {
  symbol: string; sign: 1 | -1; cid: string | null; cond: boolean; key: number[]; keyText: string; oid: number;
  before: number; beforeQuote: number; after: number; afterPx: number; final: boolean; timeBefore: string; timeAfter: string;
};
/** Not the account Mark trades (subaccount != 0): dropped, never booked, never counted against Mark's part. */
class OtherSubaccount extends Error {}
function parseRow(r: unknown): Parsed {
  if (!isObj(r) || typeof r.marketSymbol !== "string" || !isObj(r.intended) || typeof r.intended.side !== "string") throw new Error("row unreadable");
  const sub = phxRowSubaccount(r);
  if (sub === undefined) throw new Error("subaccount index missing");
  if (sub !== 0) throw new OtherSubaccount();
  const side = r.intended.side;
  const sign = /^(bid|buy)/i.test(side) ? 1 : /^(ask|sell)/i.test(side) ? -1 : 0;
  if (!sign) throw new Error(`side unreadable: ${side.slice(0, 12)}`);
  const key = [safeKey(r.slot), safeKey(r.slotIndex), safeKey(r.instructionIndex), safeKey(r.eventIndex)];
  if (key.some((k) => Number.isNaN(k))) throw new Error("ordering keys unreadable");
  let cid: string | null;
  try { const v = parsePhxClientOrderId(r.intended.clientOrderId); cid = v === null ? null : v.toString(); }       // the same reader as the port
  catch { throw new Error("client order id not exactly readable"); }
  // a fired position conditional order (Mark's stop / take profit kind) is exactly this instruction type; a classic stop or a liquidation is not
  const cond = r.instructionType === PHX_COND_FILL;
  const fb = isObj(r.fillBeforePlacement) ? r.fillBeforePlacement : undefined;
  const before = fb ? num(fb.totalBaseQtyFilled) : 0, beforeQuote = fb ? num(fb.totalQuoteQtyFilled) : 0;
  const cos = isObj(r.currentOrderState) ? r.currentOrderState : undefined;
  const after = cos && cos.filledBaseQty !== undefined && cos.filledBaseQty !== null ? num(cos.filledBaseQty) : 0;
  const afterPx = cos ? num(cos.price ?? r.price ?? r.intended.priceUsd) : NaN;
  if (!Number.isFinite(before) || before < 0 || !Number.isFinite(after) || after < 0) throw new Error("fill size unreadable");
  if (before > 0 && !(Number.isFinite(beforeQuote) && beforeQuote > 0)) throw new Error("fill value unreadable");
  if (after > 0 && !(Number.isFinite(afterPx) && afterPx > 0)) throw new Error("fill price unreadable");
  // a quote value that does not fit the intended price at all (other units?) is not booked: never a made-up fee
  const ip = num(r.intended.priceUsd);
  if (before > 0 && Number.isFinite(ip) && ip > 0) { const px = beforeQuote / before; if (px < ip * 0.5 || px > ip * 2) throw new Error("fill value does not fit the order price"); }
  const status = String((cos?.orderStatus ?? r.status) ?? "");
  const t0 = Date.parse(String(r.createdAt ?? ""));
  if (!Number.isFinite(t0)) throw new Error("time unreadable");
  const t1 = cos && typeof cos.lastFillAt === "string" && Number.isFinite(Date.parse(cos.lastFillAt)) ? Date.parse(cos.lastFillAt) : t0;
  const po = isObj(r.placedOrder) ? safeKey(r.placedOrder.orderSequenceNumber) : NaN;
  return {
    symbol: r.marketSymbol.toUpperCase(), sign: sign as 1 | -1, cid, cond, key, keyText: key.join(":"), oid: Number.isSafeInteger(po) ? po : 0,
    before, beforeQuote, after, afterPx, final: !cos || FINAL.test(status), timeBefore: new Date(t0).toISOString(), timeAfter: new Date(t1).toISOString(),
  };
}

/** The whole value of a row's fills (crossing part + later fills at the order price). */
const valueOf = (p: Parsed) => p.beforeQuote + (p.after > 0 ? p.after * p.afterPx : 0);
/**
 * The fee rows for one customer's order history (raw orders_v2 rows or a page { data }). `cids`: Mark's client order ids for this trader
 * (decimal text) -> call id. A row that cannot be read is skipped and counted (never the whole run). A resting part is booked only once its
 * order is final (`waiting` counts the others; the next run books them).
 */
/** `opts.partsMayBeMissing`: the history may not reach back to every open trade of Mark's (its start could not be determined): an untagged stop fill
 *  with no known part of Mark's is then "not known" (skipped, warned), never silently the customer's (notMark). */
export function bookPhxFills(raw: unknown, cids: Map<string, number>, who: { account: string; followerId: number }, bps: number, opts: { partsMayBeMissing?: boolean } = {}): PhxBookResult {
  const out: PhxBookResult = { rows: [], skipped: 0, waiting: 0, notMark: 0, otherSubaccounts: 0, warnings: [] };
  const list = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.data) ? raw.data : undefined;
  if (!list) { out.skipped++; out.warnings.push("order history page unreadable"); return out; }
  const parsed: Parsed[] = [];
  for (const r of list) {
    try { parsed.push(parseRow(r)); }
    catch (e) {
      if (e instanceof OtherSubaccount) { out.otherSubaccounts++; continue; }
      out.skipped++; if (out.warnings.length < 10) out.warnings.push(`row skipped: ${(e as Error).message}`);
    }
  }
  // an unreadable row may have been one of Mark's: then an untagged stop fill with no known part of Mark's is "not known", not "the customer's"
  const unreadable = out.skipped > 0 || opts.partsMayBeMissing === true;
  parsed.sort((a, b) => a.key[0]! - b.key[0]! || a.key[1]! - b.key[1]! || a.key[2]! - b.key[2]! || a.key[3]! - b.key[3]!);

  // Mark's open part per call (from his tagged fills), in history order
  const open = new Map<number, { coin: string; dir: 1 | -1; net: number }>();
  const push = (p: Parsed, part: "d" | "p", sz: number, notional: number, callId: number, dir: 1 | -1, attribution: PhxAttribution) => {
    if (!(sz > 0) || !(notional > 0)) return;
    const n = r6(notional);
    out.rows.push({
      account: who.account, follower_id: who.followerId, network: "solana", exchange: "phoenix", tid: tidOf(`${who.account}:${p.keyText}:${part}:${callId}`), oid: p.oid, call_id: callId,
      coin: p.symbol, dir: `${p.sign === dir ? "Open" : "Close"} ${dir > 0 ? "Long" : "Short"}`, time: part === "d" ? p.timeBefore : p.timeAfter,
      px: r6(notional / sz), sz: r6(sz), notional: n, builder_fee: 0, exchange_fee: 0, expected_fee: r6((n * bps) / 10_000), status: "expected",
      fee_path: part === "d" && !p.cond ? "direct" : "pending", attribution,
    });
  };
  for (const p of parsed) {
    const filled = p.before + p.after;
    if (!(filled > 0)) continue;
    const callId = p.cid !== null ? cids.get(p.cid) : undefined;
    if (callId !== undefined) {
      let o = open.get(callId);
      if (!o) { o = { coin: p.symbol, dir: p.sign, net: 0 }; open.set(callId, o); }
      if (o.coin !== p.symbol) { out.skipped++; out.warnings.push(`call ${callId}: Mark's id on two coins, row skipped`); continue; }
      o.net = Math.max(0, o.net + p.sign * o.dir * filled);
      if (p.cond) { if (p.final) push(p, "p", filled, valueOf(p), callId, o.dir, "tagged"); else out.waiting++; continue; }
      if (p.before > 0) push(p, "d", p.before, p.beforeQuote, callId, o.dir, "tagged");
      if (p.after > 0) { if (p.final) push(p, "p", p.after, p.after * p.afterPx, callId, o.dir, "tagged"); else out.waiting++; }
      else if (!p.final) out.waiting++;
      continue;
    }
    // not tagged: whatever goes against an open part of Mark's on that coin reduces it (safe direction). Only a conditional fill with no id is
    // counted as Mark's, INFERRED and capped at his part. A conditional fill with no id while Mark's part on that coin is not known: nothing booked.
    let rest = filled, took = false;
    for (const [cid2, o] of open) {
      if (!(rest > 1e-12)) break;
      if (o.coin !== p.symbol || o.dir !== -p.sign || !(o.net > 1e-12)) continue;
      const take = Math.min(rest, o.net);
      o.net -= take; rest -= take; took = true;
      if (p.cond && p.cid === null) {
        if (!p.final) { out.waiting++; continue; }
        push(p, "p", take, (take / filled) * valueOf(p), cid2, o.dir, "inferred");
      }
    }
    if (p.cond && p.cid === null && !took) {
      if (!unreadable) { out.notMark++; continue; }                // the customer's own stop / take profit: not Mark's, nothing to warn about
      out.skipped++;
      if (out.warnings.length < 10) out.warnings.push(`${p.symbol}: stop / take profit fill without Mark's id while part of the history was unreadable or may be missing: not booked`);
    }
  }
  return out;
}

/** Only the rows whose key is not booked yet (the table also ignores duplicates: a re-run books nothing twice). */
export const newPhxRows = (rows: PhxFeeRow[], booked: Set<string>): PhxFeeRow[] => rows.filter((r) => !booked.has(r.tid));

/** The builder's own Phoenix trader account (subaccount 0): collected collateral and the pending (not yet claimed) escrow requests, in USDC. */
export function phxBuilderFunds(raw: unknown): { collectedUsd: number; pendingUsd: number; unknownRequests: number } {
  const subs = isObj(raw) && isObj(raw.snapshot) ? raw.snapshot.subaccounts : undefined;
  if (!Array.isArray(subs)) throw new Error("builder trader state unreadable");
  const sub = subs.length ? subs.find((s) => isObj(s) && s.subaccountIndex === 0) : undefined;
  if (subs.length && !isObj(sub)) throw new Error("builder cross account (subaccount 0) missing from the trader state");
  if (!isObj(sub)) throw new Error("builder trader account not found");
  const collectedUsd = num(sub.collateral) / 1e6;
  if (!Number.isFinite(collectedUsd)) throw new Error("builder collateral unreadable");
  let pending = 0, unknownRequests = 0;
  for (const q of Array.isArray(sub.escrowRequests) ? sub.escrowRequests : []) {
    const acts = isObj(q) && Array.isArray(q.actions) ? q.actions : undefined;
    if (!acts) { unknownRequests++; continue; }
    let known = true, sum = 0;
    for (const a of acts) {
      if (isObj(a) && a.kind === "noop") continue;
      const v = isObj(a) && a.kind === "cash" ? num(a.amount) : NaN;
      if (!Number.isFinite(v) || v < 0) { known = false; break; }
      sum += v;
    }
    if (known) pending += sum / 1e6; else unknownRequests++;
  }
  return { collectedUsd: r6(collectedUsd), pendingUsd: r6(pending), unknownRequests };
}

/**
 * What arrived as fees on the builder's account so far: collateral now minus the owner's own deposits plus his withdrawals (USDC native units,
 * 6 decimals). Transfers and anything else are fee inflows (part of the collateral). Unreadable throws.
 */
export function phxReceivedUsd(collateralUsd: number, history: unknown): number {
  const rows = Array.isArray(history) ? history : isObj(history) && Array.isArray(history.data) ? history.data : undefined;
  if (!rows) throw new Error("builder collateral history unreadable");
  let net = 0;
  for (const r of rows) {
    if (!isObj(r) || typeof r.eventType !== "string") throw new Error("builder collateral history row unreadable");
    const t = r.eventType.toLowerCase();
    if (t !== "deposit" && t !== "withdrawal" && t !== "withdraw") continue;
    const amt = num(r.amount);
    if (!Number.isFinite(amt)) throw new Error("builder collateral history amount unreadable");
    net += t === "deposit" ? Math.abs(amt) / 1e6 : -Math.abs(amt) / 1e6;
  }
  return r6(collateralUsd - net);
}

/** How much less arrived (received + still pending) than the book expects, when it is more than 5 cents and 2 %. null = no gap or unknown. */
export function phxFeeGap(bookedUsd: number, receivedUsd: number | null, pendingUsd: number | null): number | null {
  if (receivedUsd === null || !Number.isFinite(receivedUsd) || !Number.isFinite(bookedUsd)) return null;
  const gap = bookedUsd - receivedUsd - (pendingUsd !== null && Number.isFinite(pendingUsd) ? pendingUsd : 0);
  return gap > Math.max(0.05, bookedUsd * 0.02) ? r6(gap) : null;
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** The claim note: Mondays (when something waits or it cannot be read) or any day with more than PHX_PENDING_NOTE_USD pending; at most once per UTC day. */
export function phxReminderDue(nowMs: number, pendingUsd: number | null, lastDay: string | undefined): boolean {
  if (lastDay === utcDay(nowMs)) return false;
  if (pendingUsd !== null && pendingUsd > PHX_PENDING_NOTE_USD) return true;
  return new Date(nowMs).getUTCDay() === 1 && (pendingUsd === null || pendingUsd > 0.005);
}
const usdc = (x: number) => `${x.toFixed(2).replace(".", ",")} USDC`;
/** The owner's German note (plain text, no address, no key). */
export function phxReminderText(o: { pendingUsd: number | null; collectedUsd: number | null; bookedUsd: number }): string {
  return `💰 Phoenix-Gebühren (Flight)\n\n` +
    (o.pendingUsd === null ? "Wartende Gebühren: nicht lesbar, bitte selbst nachsehen.\n" : `Wartet auf Abholung: ${usdc(o.pendingUsd)}\n`) +
    `Auf dem Builder-Konto: ${o.collectedUsd === null ? "nicht lesbar" : usdc(o.collectedUsd)}\n` +
    `Laut Gebühren-Buch erwartet (gesamt): ${usdc(o.bookedUsd)}\n\n` +
    `Wartende Gebühren bitte auf flight.phoenix.trade abholen (Claim Funds); Auszahlen machst du selbst.`;
}
export function phxGapText(gapUsd: number, bookedUsd: number): string {
  return `⚠️ Phoenix-Gebühren stimmen nicht\n\nAuf dem Builder-Konto (inklusive wartender Gebühren) sind ${usdc(gapUsd)} weniger angekommen, als das Gebühren-Buch für Ausführungen älter als 48 Stunden erwartet (${usdc(bookedUsd)}). Bitte auf flight.phoenix.trade prüfen.`;
}
