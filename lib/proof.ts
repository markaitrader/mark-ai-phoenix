/**
 * "Proof": what anyone can check about Mark on Solana without trusting us (PURE: no network, no database; the wiring is in lib/proof-io.ts).
 *
 * Built for the Solana perps hackathon (December 2026). Three things are shown, all read from the chain or from Phoenix:
 *  - the latest transactions Mark sent (paid by Mark's fee payer), each with a link to the explorer and, where Phoenix's own order history says
 *    exactly what that transaction did, a plain line ("Opened short SOL 1.5 at 71"),
 *  - who may trade a given wallet's Phoenix account (Mark's delegated key, the owner, someone else, nobody),
 *  - how many accounts follow Mark and how much USDC sits under him (numbers only, never an address).
 * Nothing here is guessed: a transaction without a certain match gets no description, a damaged row is skipped.
 */

const B58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
/** A transaction signature is 64 bytes in base58: 86 to 88 characters. */
const isSig = (s: unknown): s is string => typeof s === "string" && s.length >= 86 && s.length <= 88 && B58.test(s);
/** An address is 32 bytes in base58: 32 to 44 characters. */
const isAddr = (s: unknown): s is string => typeof s === "string" && s.length >= 32 && s.length <= 44 && B58.test(s);

export const solscanTx = (sig: string): string => (isSig(sig) ? `https://solscan.io/tx/${sig}` : "");
export const solscanAccount = (addr: string): string => (isAddr(addr) ? `https://solscan.io/account/${addr}` : "");

export type ChainSig = { signature: string; slot: number; blockTime: number | null; err: unknown };
export type Fill = { slot: number; coin: string; side: "long" | "short"; action: "opened" | "closed"; qty: number; price: number; at: string };
export type FeedFill = { coin: string; side: "long" | "short"; action: "opened" | "closed" };
export type FeedItem = { signature: string; url: string; time: string | null; ok: boolean; what: string | null; /** what the transaction did, when that is certain (same certainty as `what`) */ fill: FeedFill | null };

const num = (v: unknown): number | null => {
  const n = typeof v === "string" || typeof v === "number" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * The fills of Mark's own orders in Phoenix's order history (orders_v2 rows): only delegated market orders that really filled. Keyed by slot.
 * A buy that opens is a long, a sell that opens is a short; a reduce-only buy closes a short, a reduce-only sell closes a long.
 * The price is the average of the fill (quote filled / base filled). Everything else, and every row that is not fully readable, is skipped.
 */
export function fillsFromOrders(rows: unknown[]): Map<number, Fill[]> {
  const out = new Map<number, Fill[]>();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!isObj(r) || r.instructionType !== "PlaceMarketOrderDelegated" || r.status !== "filled") continue;
    const slot = num(r.slot);
    const coin = typeof r.marketSymbol === "string" ? r.marketSymbol.trim() : "";
    const buy = isObj(r.intended) ? r.intended.side : undefined;
    const f = isObj(r.fillBeforePlacement) ? r.fillBeforePlacement : null;
    const qty = f ? num(f.totalBaseQtyFilled) : null, quote = f ? num(f.totalQuoteQtyFilled) : null;
    if (slot === null || !Number.isInteger(slot) || !coin || (buy !== "buy" && buy !== "sell") || qty === null || quote === null || qty <= 0 || quote <= 0) continue;
    const reduce = r.isReduceOnly === true;
    const side: "long" | "short" = (buy === "buy") !== reduce ? "long" : "short";
    const at = typeof r.createdAt === "string" ? r.createdAt : "";
    const fill: Fill = { slot, coin, side, action: reduce ? "closed" : "opened", qty, price: quote / qty, at };
    out.set(slot, [...(out.get(slot) ?? []), fill]);
  }
  return out;
}

const nice = (n: number): string => (Math.abs(n) >= 100 ? String(Math.round(n * 100) / 100) : String(Number(n.toPrecision(6))));
const sentence = (f: Fill): string => `${f.action === "opened" ? "Opened" : "Closed"} ${f.side} ${f.coin} ${nice(f.qty)} at ${nice(f.price)}`;

/**
 * The public list of Mark's transactions, newest first. A signature gets a description only when exactly one transaction of Mark's sits in its
 * slot and exactly one fill: then it cannot be anything else. Anything unclear stays without a description.
 */
export function buildFeed(sigs: ChainSig[], fills: Map<number, Fill[]>, limit: number): FeedItem[] {
  const good = (Array.isArray(sigs) ? sigs : []).filter((s) => s && isSig(s.signature) && Number.isFinite(s.slot));
  const perSlot = new Map<number, number>();
  for (const s of good) perSlot.set(s.slot, (perSlot.get(s.slot) ?? 0) + 1);
  return good
    .slice()
    .sort((a, b) => b.slot - a.slot)
    .slice(0, Math.max(0, limit))
    .map((s) => {
      const f = fills.get(s.slot);
      const one = perSlot.get(s.slot) === 1 && f && f.length === 1 ? f[0]! : null;
      const what = one ? sentence(one) : null;
      const time = s.blockTime !== null && Number.isFinite(s.blockTime) ? new Date(s.blockTime * 1000).toISOString() : null;
      return { signature: s.signature, url: solscanTx(s.signature), time, ok: s.err === null || s.err === undefined, what, fill: one ? { coin: one.coin, side: one.side, action: one.action } : null };
    });
}

export type AuthorityState = "mark" | "owner" | "other" | "none" | "unknown";
export type AuthorityVerdict = { state: AuthorityState; markCanTrade: boolean; markCanWithdraw: false; text: string };

/**
 * Who may trade this wallet's Phoenix account. `positionAuthority` is what the chain says (undefined = no account, null = could not be read).
 * Mark can only ever be the position authority: the right to trade. Withdrawing stays with the owner's own wallet, so markCanWithdraw is
 * false in every state.
 */
export function authorityVerdict(owner: string, positionAuthority: string | null | undefined, markKeys: string[]): AuthorityVerdict {
  if (positionAuthority === null) return { state: "unknown", markCanTrade: false, markCanWithdraw: false, text: "The chain could not be read right now. Please try again in a moment." };
  if (positionAuthority === undefined) return { state: "none", markCanTrade: false, markCanWithdraw: false, text: "This wallet has no Phoenix account, so Mark cannot touch anything." };
  if (markKeys.includes(positionAuthority)) return { state: "mark", markCanTrade: true, markCanWithdraw: false, text: "Mark may open and close trades on this account. Mark cannot withdraw or move any funds: only the owner's wallet can." };
  if (positionAuthority === owner) return { state: "owner", markCanTrade: false, markCanWithdraw: false, text: "Only the owner's own wallet may trade this account. Mark has no permission here." };
  return { state: "other", markCanTrade: false, markCanWithdraw: false, text: "Another key, not Mark's, may trade this account. Mark has no permission here." };
}

export type FollowerLite = { status: string; equityUsd: number | null };
/** How many accounts follow Mark and how many whole USDC sit under him (active and paused accounts; revoked and unfinished sign-ups do not count). */
export function proofTotals(rows: FollowerLite[]): { following: number; paused: number; usdcUnderMark: number } {
  let following = 0, paused = 0, usd = 0;
  for (const r of Array.isArray(rows) ? rows : []) {
    if (r.status !== "active" && r.status !== "paused") continue;
    if (r.status === "active") following++; else paused++;
    if (r.equityUsd !== null && Number.isFinite(r.equityUsd) && r.equityUsd > 0) usd += r.equityUsd;
  }
  return { following, paused, usdcUnderMark: Math.floor(usd) };
}

export type OpenCallLite = { id: number; symbol: string; side: string; entry: number; stop: number; tp1: number; tp2: number; tp3: number; hit_idx: number; opened_at: string };
export type LiveItem = { id: number; symbol: string; side: "long" | "short"; entry: number; stop: number; targets: [number, number, number]; targetsHit: number; openedAt: string; followers: number; txUrl: string | null };

/**
 * "Mark is trading now": Mark's open calls as he placed them, how many accounts hold each one on Phoenix, and the explorer link of the newest
 * successful opening of that coin and side since the call began. A follower holds a call when its `entered` record (call id -> size) shows a size
 * above zero; revoked and unfinished accounts never count, a damaged record counts as nobody. A call that is not fully readable is left out.
 */
export function liveStatus(calls: OpenCallLite[], followers: { status: string; entered: unknown }[], feed: FeedItem[]): LiveItem[] {
  const out: LiveItem[] = [];
  for (const c of Array.isArray(calls) ? calls : []) {
    if (!isObj(c)) continue;
    const side = c.side === "LONG" ? "long" : c.side === "SHORT" ? "short" : null;
    const nums = [c.entry, c.stop, c.tp1, c.tp2, c.tp3].map((n) => (typeof n === "number" && Number.isFinite(n) ? n : null));
    const opened = Date.parse(String(c.opened_at ?? ""));
    if (!side || typeof c.symbol !== "string" || !c.symbol.trim() || !Number.isInteger(c.id) || nums.some((n) => n === null) || !Number.isFinite(opened)) continue;
    let holding = 0;
    for (const f of Array.isArray(followers) ? followers : []) {
      if (!f || (f.status !== "active" && f.status !== "paused") || !isObj(f.entered)) continue;
      const v = (f.entered as Record<string, unknown>)[String(c.id)];
      if (typeof v === "number" && v > 0) holding++;
    }
    let tx: string | null = null, txAt = -Infinity;
    for (const it of Array.isArray(feed) ? feed : []) {
      if (!it || !it.ok || !it.fill || it.fill.action !== "opened" || it.fill.coin !== c.symbol || it.fill.side !== side || !it.time) continue;
      const at = Date.parse(it.time);
      if (Number.isFinite(at) && at >= opened && at > txAt && it.url) { tx = it.url; txAt = at; }
    }
    const [entry, stop, tp1, tp2, tp3] = nums as number[];
    const hit = Number.isInteger(c.hit_idx) && c.hit_idx >= 0 && c.hit_idx <= 3 ? c.hit_idx : 0;
    out.push({ id: c.id, symbol: c.symbol, side, entry: entry!, stop: stop!, targets: [tp1!, tp2!, tp3!], targetsHit: hit, openedAt: new Date(opened).toISOString(), followers: holding, txUrl: tx });
  }
  return out.sort((a, b) => Date.parse(b.openedAt) - Date.parse(a.openedAt));
}
