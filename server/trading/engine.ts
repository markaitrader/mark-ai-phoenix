/**
 * The copy trader: a call from the Telegram group becomes orders on every follower's Phoenix account, signed by Mark's per-customer key
 * (position authority only: it can trade, never withdraw). Built on lib/phxexec-io.ts (connectPhx, flattenPhx), which only ever touches
 * orders that carry Mark's id.
 *
 *  - open:  a fifth of the money the customer lets Mark use, at the customer's leverage, market in, stop and last target on chain.
 *  - tp1:   the stop moves just behind the entry (lib/challenge.ts stopAfterTp1).
 *  - close: Mark's part of the call is closed and his leftover orders on the coin cancelled (flattenPhx).
 */
import type { Call, Follower } from "@prisma/client";
import { RULES, stopAfterTp1 } from "../../lib/challenge.js";
import { budgetOf } from "../../lib/exec.js";
import { PHX_CONSENT_VERSION } from "../../lib/followers.js";
import { flattenPhx, PHX_REVOKED_MSG, phxEquityUsd, type PhxPort } from "../../lib/phxexec-io.js";
import type { ParsedCall } from "../telegram/parse.js";
import { db } from "../db.js";
import { env, missingConfig } from "../env.js";
import { phx, withPort } from "../phoenix/deps.js";

/** Mark skips entries under this (Phoenix lot sizes, lib/phx-tx.ts). */
const MIN_ORDER_USD = 10;
const SLIPPAGE = 0.01;

const roundDown = (x: number, decimals: number) => Math.floor(x * 10 ** decimals + 1e-9) / 10 ** decimals;
const priceDecimals = (n: number) => (n >= 1000 ? 1 : n >= 10 ? 3 : n >= 1 ? 4 : 6);
const px = (n: number) => Number(n.toFixed(priceDecimals(n)));

export type Event = { type: "call" | "trade"; text: string; at: number };
const listeners = new Set<(e: Event) => void>();
export const onEvent = (fn: (e: Event) => void) => { listeners.add(fn); return () => listeners.delete(fn); };
const emit = (e: Event) => { for (const l of listeners) { try { l(e); } catch { /* a listener never stops trading */ } } };

/** Mark's levels for a new call: the message's own where it gave them, his public rules where it did not. */
export function levelsFor(c: Extract<ParsedCall, { kind: "open" }>, mid: number) {
  const long = c.side === "LONG", d = long ? 1 : -1;
  const entry = c.entry ?? mid;
  const stop = c.stop ?? px(entry * (1 - d * RULES.stopPct));
  const tps = [0, 1, 2].map((i) => c.tps[i] ?? px(entry * (1 + d * RULES.tpPcts[i]!)));
  return { entry, stop, tp1: tps[0]!, tp2: tps[1]!, tp3: tps[2]! };
}

export const tradingReady = () => missingConfig().trading.length === 0 && missingConfig().phoenix.length === 0;

/** Saves a call (once per message) and, when `live`, trades it for every follower. Backfilled history is only recorded. */
export async function handleCall(parsed: ParsedCall, msg: { chatId: string; messageId: number; text: string; at: Date }, live: boolean): Promise<void> {
  if (parsed.kind === "open") {
    const exists = await db.call.findUnique({ where: { chatId_messageId: { chatId: msg.chatId, messageId: msg.messageId } } });
    if (exists) return;
    // the same call from Mark's published record (or an earlier copy): never twice
    if (parsed.entry !== undefined) {
      const twin = await db.call.findFirst({ where: { symbol: parsed.symbol, side: parsed.side, entry: { gte: parsed.entry * (1 - 1e-3), lte: parsed.entry * (1 + 1e-3) }, openedAt: { gte: new Date(msg.at.getTime() - 6 * 3_600_000), lte: new Date(msg.at.getTime() + 6 * 3_600_000) } } });
      if (twin) return;
    }
    const already = await db.call.findFirst({ where: { symbol: parsed.symbol, status: "open" } });
    if (already) { console.log(`[calls] ${parsed.symbol}: a call is already open (#${already.id}), message ignored`); return; }
    let mid: number | undefined;
    try { mid = await phx().http.mid(parsed.symbol); } catch { /* no price: only a call with an entry is taken */ }
    if (!mid && parsed.entry === undefined) { console.warn(`[calls] ${parsed.symbol}: no price and no entry, not taken`); return; }
    const lv = levelsFor(parsed, mid ?? parsed.entry!);
    const call = await db.call.create({ data: { chatId: msg.chatId, messageId: msg.messageId, symbol: parsed.symbol, side: parsed.side, ...lv, raw: msg.text.slice(0, 2000), openedAt: msg.at } });
    emit({ type: "call", text: `${call.side === "LONG" ? "Long" : "Short"} ${call.symbol}`, at: Date.now() });
    console.log(`[calls] #${call.id} ${call.side} ${call.symbol} entry ${call.entry} stop ${call.stop} tp3 ${call.tp3}${live ? "" : " (history)"}`);
    if (live) await forFollowers(call, (f, port) => openFor(f, port, call));
    return;
  }
  const call = await db.call.findFirst({ where: { symbol: parsed.symbol, status: "open" }, orderBy: { openedAt: "desc" } });
  if (!call) return;
  if (parsed.kind === "tp") {
    if (parsed.idx <= call.hitIdx) return;
    const updated = await db.call.update({ where: { id: call.id }, data: { hitIdx: parsed.idx } });
    console.log(`[calls] #${call.id} ${call.symbol}: target ${parsed.idx} reached`);
    if (live && parsed.idx >= 1 && call.hitIdx < 1) await forFollowers(updated, (f, port) => moveStopFor(f, port, updated));
    return;
  }
  let closePx = parsed.price;
  if (!closePx) { try { closePx = await phx().http.mid(call.symbol); } catch { /* recorded without a price */ } }
  if (!closePx) closePx = parsed.why === "stop" ? (call.hitIdx >= 1 ? stopAfterTp1({ entry: call.entry, side: call.side as "LONG" | "SHORT" }) : call.stop) : parsed.why === "target" ? call.tp3 ?? undefined : undefined;
  await closeCall(call, parsed.why, closePx, msg.at, live);
}

/** Marks a call closed and, when `live`, closes Mark's part of it on every account that holds one. */
export async function closeCall(call: Call, why: string, closePx: number | undefined, at: Date, live: boolean): Promise<void> {
  const closed = await db.call.update({ where: { id: call.id }, data: { status: "closed", closedAt: at, closePx: closePx ?? null, closeWhy: why } });
  emit({ type: "call", text: `${call.symbol} closed`, at: Date.now() });
  console.log(`[calls] #${call.id} ${call.symbol} closed (${why}) at ${closePx ?? "?"}`);
  if (live) await forFollowers(closed, (f, port) => closeFor(f, port, closed), (f) => Number((f.entered as Record<string, number>)?.[call.id] ?? 0) > 0);
}

/** Runs `fn` for every active follower (one at a time: Mark's fee payer sends them in turn). A failure on one account never stops the others. */
async function forFollowers(call: Call, fn: (f: Follower, port: PhxPort, entered: Record<string, number>) => Promise<string>, only?: (f: Follower) => boolean) {
  if (!tradingReady()) { console.warn(`[trade] not configured (${[...missingConfig().phoenix, ...missingConfig().trading].join(", ")}): call #${call.id} recorded only`); return; }
  const followers = (await db.follower.findMany({ where: { exchange: "phoenix", status: { in: ["active", "paused"] }, agentKeyEnc: { not: "" } } })).filter((f) => !only || only(f));
  for (const f of followers) {
    // a paused customer gets no new entries, but Mark still manages and closes what he opened
    if (call.status === "open" && call.hitIdx === 0 && (f.status !== "active" || f.consentVersion !== PHX_CONSENT_VERSION)) continue;
    try {
      const note = await withPort(f.account, (port, entered) => fn(f, port, entered));
      await db.follower.update({ where: { account: f.account }, data: { lastRunAt: new Date(), lastNote: note.slice(0, 300), lastError: null } });
    } catch (e) {
      await recordFailure(f.account, e, call);
    }
  }
}

/** A run that failed on one account: noted on the row (a revoke pauses the customer: Mark lost the permission), and in "What it did" for a call. */
export async function recordFailure(account: string, e: unknown, call?: Call): Promise<string> {
  const m = String((e as Error)?.message ?? e);
  console.warn(`[trade] ${account.slice(0, 4)}…${call ? ` call #${call.id}` : ""}: ${m.slice(0, 200)}`);
  await db.follower.update({ where: { account }, data: { lastRunAt: new Date(), lastError: m.slice(0, 300), lastErrorAt: new Date(), ...(m.startsWith(PHX_REVOKED_MSG) ? { status: "paused" } : {}) } }).catch(() => undefined);
  if (call) await db.followerTrade.create({ data: { account, callId: call.id, symbol: call.symbol, side: call.side.toLowerCase(), action: "failed", note: m.slice(0, 200) } }).catch(() => undefined);
  return m;
}

async function skip(f: Follower, call: Call, why: string): Promise<string> {
  await db.followerTrade.create({ data: { account: f.account, callId: call.id, symbol: call.symbol, side: call.side.toLowerCase(), action: "skipped", note: why } });
  emit({ type: "trade", text: `${call.symbol}: skipped (${why})`, at: Date.now() });
  return `call #${call.id}: skipped, ${why}`;
}

export async function setEntered(account: string, callId: number, size: number) {
  const f = await db.follower.findUnique({ where: { account } });
  const entered = { ...((f?.entered ?? {}) as Record<string, number>), [callId]: size };
  await db.follower.update({ where: { account }, data: { entered } });
}

export async function openFor(f: Follower, port: PhxPort, call: Call): Promise<string> {
  await port.checkAuthority();
  const feeBad = await port.builderFeeProblem();
  if (feeBad) return skip(f, call, "Mark's fee on chain is not the agreed one");
  const coin = call.symbol;
  const sz = port.szDecimals(coin);
  if (sz === undefined) return skip(f, call, `${coin} is not traded on Phoenix`);
  const [bal, st, mid, dayPnl] = await Promise.all([port.balanceUsd(), port.state(coin), port.mid(coin), port.dayPnlUsd()]);
  if (st.position) return skip(f, call, `you hold your own ${coin} position on this account`);
  if (st.openPositions >= RULES.maxOpen) return skip(f, call, `${RULES.maxOpen} trades are open already`);
  if (dayPnl <= -(bal * f.maxDailyLossPct) / 100) return skip(f, call, "today's loss limit is reached");
  if (!mid) return skip(f, call, "no price");
  const long = call.side === "LONG";
  if (long ? call.stop >= mid : call.stop <= mid) return skip(f, call, "the price is already past the stop");
  const notional = budgetOf(bal, f.sharePct) * RULES.marginFrac * f.leverage;
  if (notional < MIN_ORDER_USD) return skip(f, call, `the trade would be ${notional.toFixed(2)} USD, under Phoenix's minimum`);
  const size = roundDown(notional / mid, sz);
  if (!(size > 0)) return skip(f, call, "the trade would be smaller than one lot");
  const tp = call.tp3 ?? call.tp2 ?? call.tp1;
  const log = await port.apply([
    { type: "open", coin, isBuy: long, size, limitPx: mid * (long ? 1 + SLIPPAGE : 1 - SLIPPAGE) },
    { type: "placeStop", coin, isBuy: !long, size, triggerPx: call.stop },
    ...(tp ? [{ type: "placeTp" as const, coin, isBuy: !long, size, limitPx: tp }] : []),
  ], { callId: call.id });
  await setEntered(f.account, call.id, size);
  await db.followerTrade.create({ data: { account: f.account, callId: call.id, symbol: coin, side: long ? "long" : "short", action: "opened", size, price: mid } });
  emit({ type: "trade", text: `${long ? "Long" : "Short"} ${coin} opened`, at: Date.now() });
  return log.join("; ");
}

export async function moveStopFor(f: Follower, port: PhxPort, call: Call): Promise<string> {
  return placeStopFor(f, port, call, stopAfterTp1({ entry: call.entry, side: call.side as "LONG" | "SHORT" }));
}

/** Mark's own stop(s) of this call on the account: triggers on the stop side of the entry. */
export const markStopsOf = (port: PhxPort, call: Pick<Call, "id" | "entry" | "side">, orders: Awaited<ReturnType<PhxPort["state"]>>["orders"]) =>
  orders.filter((o) => o.mark === true && o.isTrigger && port.callOf(o.oid) === call.id && o.triggerPx !== undefined && (call.side === "LONG" ? o.triggerPx < call.entry : o.triggerPx > call.entry));

/** Puts the stop of Mark's part of this call at `stopPx`: the new one first, then the old ones go (never a moment without a stop). */
export async function placeStopFor(f: Follower, port: PhxPort, call: Call, stopPx: number): Promise<string> {
  const size = Number((f.entered as Record<string, number>)?.[call.id] ?? 0);
  if (!(size > 0)) return `call #${call.id}: nothing of Mark's`;
  const coin = call.symbol, long = call.side === "LONG";
  const part = await port.markPart(call.id, call.openedAt.getTime() - 60_000);
  if (!(part.net > 0)) return `call #${call.id}: Mark's part is already closed`;
  const st = await port.state(coin);
  const stops = markStopsOf(port, call, st.orders);
  const lines = await port.apply([{ type: "placeStop", coin, isBuy: !long, size: part.net, triggerPx: stopPx }, ...stops.map((o) => ({ type: "cancel" as const, coin, oid: o.oid }))], { callId: call.id });
  return lines.join("; ");
}

export async function closeFor(f: Follower, port: PhxPort, call: Call): Promise<string> {
  const entered = { [call.id]: Number((f.entered as Record<string, number>)?.[call.id] ?? 0) };
  const mid = await port.mid(call.symbol).catch(() => undefined);
  const r = await flattenPhx(port, entered, call.symbol);
  if (r.flat) {
    await setEntered(f.account, call.id, -1);                   // -1: Mark's trade here is over (flattenPhx skips negative keys)
    const long = call.side === "LONG", size = entered[call.id]!;
    const pnl = mid && size > 0 ? (mid - call.entry) * size * (long ? 1 : -1) : null;
    await db.followerTrade.create({ data: { account: f.account, callId: call.id, symbol: call.symbol, side: long ? "long" : "short", action: "closed", size, price: mid ?? null, pnlUsd: pnl } });
    emit({ type: "trade", text: `${call.symbol} closed`, at: Date.now() });
  }
  return r.text;
}

// ---------- the equity of Mark's own account, for the chart ----------

export async function snapshotMark(): Promise<void> {
  if (!env.markAuthority || !env.rpcUrl) return;
  try {
    const raw = await phx().http.traderState(env.markAuthority) as any;
    const equityUsd = phxEquityUsd(raw);
    const positions: any[] = (raw?.traderSubaccounts ?? raw?.subaccounts ?? []).flatMap((s: any) => s?.positions ?? []);
    const notional = positions.reduce((s, p) => s + Math.abs(Number(p?.positionValue ?? p?.notional ?? 0)) || s, 0);
    if (Number.isFinite(equityUsd) && equityUsd > 0) await db.equitySnapshot.create({ data: { equityUsd, notional: Number.isFinite(notional) ? notional : 0 } });
  } catch (e) { console.warn("[chart] Mark's account unreadable:", String((e as Error)?.message ?? e).slice(0, 120)); }
}
