import { test } from "node:test";
import assert from "node:assert/strict";
import { authorityVerdict, buildFeed, fillsFromOrders, liveStatus, proofTotals, solscanAccount, solscanTx, type ChainSig, type FeedItem } from "../lib/proof.js";

const SIG_A = "5".repeat(88);
const SIG_B = "4".repeat(87);
const SIG_C = "3".repeat(88);
const OWNER = "11111111111111111111111111111111";
const MARK = "So11111111111111111111111111111111111111112";

const row = (o: Record<string, unknown> = {}) => ({
  slot: 100, instructionType: "PlaceMarketOrderDelegated", marketSymbol: "SOL", status: "filled", isReduceOnly: false,
  intended: { side: "sell" }, fillBeforePlacement: { totalBaseQtyFilled: "1.5", totalQuoteQtyFilled: "106.5" },
  createdAt: "2026-12-02T10:00:00.000000Z", ...o,
});

test("solscan links only for well-formed ids", () => {
  assert.equal(solscanTx(SIG_A), `https://solscan.io/tx/${SIG_A}`);
  assert.equal(solscanTx("not a signature"), "");
  assert.equal(solscanTx(`${SIG_A}"><script>`), "");
  assert.equal(solscanAccount(OWNER), `https://solscan.io/account/${OWNER}`);
  assert.equal(solscanAccount("abc"), "");
});

test("fills: Mark's delegated market orders become opened / closed lines with the average price", () => {
  const f = fillsFromOrders([row(), row({ slot: 101, isReduceOnly: true, intended: { side: "buy" }, marketSymbol: "BTC", fillBeforePlacement: { totalBaseQtyFilled: "0.002", totalQuoteQtyFilled: "120" } })]);
  assert.deepEqual(f.get(100), [{ slot: 100, coin: "SOL", side: "short", action: "opened", qty: 1.5, price: 71, at: "2026-12-02T10:00:00.000000Z" }]);
  assert.deepEqual(f.get(101), [{ slot: 101, coin: "BTC", side: "short", action: "closed", qty: 0.002, price: 60000, at: "2026-12-02T10:00:00.000000Z" }]);
});

test("fills: a buy that opens is a long, a sell that closes is a long being closed", () => {
  const f = fillsFromOrders([row({ intended: { side: "buy" } }), row({ slot: 7, isReduceOnly: true, intended: { side: "sell" } })]);
  assert.equal(f.get(100)![0]!.side, "long");
  assert.equal(f.get(7)![0]!.side, "long");
  assert.equal(f.get(7)![0]!.action, "closed");
});

test("fills: other instruction kinds, unfilled orders and damaged rows are skipped, never guessed", () => {
  const f = fillsFromOrders([
    row({ instructionType: "PlaceLimitOrder" }), row({ status: "placed" }), row({ fillBeforePlacement: null }),
    row({ fillBeforePlacement: { totalBaseQtyFilled: "0", totalQuoteQtyFilled: "0" } }), row({ slot: "x" }), null, "junk", 5,
    row({ intended: { side: "sideways" } }), row({ marketSymbol: "" }),
  ]);
  assert.equal(f.size, 0);
});

test("feed: a signature gets the fill of its slot; newest first; failed transactions say so", () => {
  const sigs: ChainSig[] = [
    { signature: SIG_A, slot: 100, blockTime: 1_780_000_000, err: null },
    { signature: SIG_B, slot: 105, blockTime: 1_780_000_100, err: { InstructionError: [0, "x"] } },
    { signature: SIG_C, slot: 90, blockTime: null, err: null },
  ];
  const feed = buildFeed(sigs, fillsFromOrders([row()]), 10);
  assert.deepEqual(feed.map((x) => x.signature), [SIG_B, SIG_A, SIG_C]);
  assert.equal(feed[0]!.ok, false);
  assert.equal(feed[1]!.ok, true);
  assert.equal(feed[1]!.what, "Opened short SOL 1.5 at 71");
  assert.equal(feed[1]!.url, `https://solscan.io/tx/${SIG_A}`);
  assert.equal(feed[2]!.time, null);
  assert.equal(feed[2]!.what, null);
});

test("feed: two transactions in one slot get no detail (it could be either), the limit is honoured", () => {
  const sigs: ChainSig[] = [
    { signature: SIG_A, slot: 100, blockTime: 10, err: null },
    { signature: SIG_B, slot: 100, blockTime: 10, err: null },
    { signature: SIG_C, slot: 50, blockTime: 5, err: null },
  ];
  const feed = buildFeed(sigs, fillsFromOrders([row()]), 2);
  assert.equal(feed.length, 2);
  assert.ok(feed.every((x) => x.what === null));
});

test("feed: signatures that are not well-formed are dropped", () => {
  const feed = buildFeed([{ signature: "bad", slot: 1, blockTime: 1, err: null }, { signature: SIG_A, slot: 2, blockTime: 1, err: null }], new Map(), 10);
  assert.deepEqual(feed.map((x) => x.signature), [SIG_A]);
});

test("authority verdict: who may trade this account", () => {
  assert.equal(authorityVerdict(OWNER, MARK, [MARK]).state, "mark");
  assert.equal(authorityVerdict(OWNER, OWNER, [MARK]).state, "owner");
  assert.equal(authorityVerdict(OWNER, "Stranger1111111111111111111111111111111111", [MARK]).state, "other");
  assert.equal(authorityVerdict(OWNER, undefined, [MARK]).state, "none");
  assert.equal(authorityVerdict(OWNER, null, [MARK]).state, "unknown");
});

test("authority verdict: Mark's permission is trade only; the owner keeps withdrawals and can take it back", () => {
  const v = authorityVerdict(OWNER, MARK, [MARK]);
  assert.equal(v.markCanTrade, true);
  assert.equal(v.markCanWithdraw, false);
  assert.match(v.text, /cannot withdraw/i);
  const o = authorityVerdict(OWNER, OWNER, [MARK]);
  assert.equal(o.markCanTrade, false);
  assert.equal(o.markCanWithdraw, false);
});

test("totals: only active accounts count as following; money is rounded down to whole USDC", () => {
  const t = proofTotals([
    { status: "active", equityUsd: 120.9 }, { status: "active", equityUsd: 30 }, { status: "paused", equityUsd: 10 },
    { status: "revoked", equityUsd: 500 }, { status: "pending", equityUsd: 1000 }, { status: "active", equityUsd: null },
  ]);
  assert.deepEqual(t, { following: 3, paused: 1, usdcUnderMark: 160 });
});

const call = (o: Record<string, unknown> = {}) => ({ id: 7, symbol: "SOL", side: "SHORT" as const, entry: 71, stop: 74, tp1: 68, tp2: 65, tp3: 60, hit_idx: 1, opened_at: "2026-12-02T10:00:00.000Z", ...o });
const item = (o: Partial<FeedItem> = {}): FeedItem => ({ signature: SIG_A, url: solscanTx(SIG_A), time: "2026-12-02T10:01:00.000Z", ok: true, what: "Opened short SOL 1.5 at 71", fill: { coin: "SOL", side: "short", action: "opened" }, ...o });

test("feed: a described transaction carries its coin, side and action", () => {
  const feed = buildFeed([{ signature: SIG_A, slot: 100, blockTime: 10, err: null }], fillsFromOrders([row()]), 5);
  assert.deepEqual(feed[0]!.fill, { coin: "SOL", side: "short", action: "opened" });
  assert.equal(buildFeed([{ signature: SIG_B, slot: 9, blockTime: 10, err: null }], new Map(), 5)[0]!.fill, null);
});

test("live status: the call as Mark placed it, with how many accounts hold it", () => {
  const out = liveStatus([call()], [
    { status: "active", entered: { "7": 0.42 } }, { status: "paused", entered: { "7": 1 } }, { status: "active", entered: { "7": 0 } },
    { status: "active", entered: { "7": -1 } }, { status: "active", entered: { "8": 5 } }, { status: "revoked", entered: { "7": 3 } }, { status: "pending", entered: { "7": 3 } },
  ], []);
  assert.equal(out.length, 1);
  assert.deepEqual({ ...out[0]!, openedAt: "x" }, { id: 7, symbol: "SOL", side: "short", entry: 71, stop: 74, targets: [68, 65, 60], targetsHit: 1, openedAt: "x", followers: 2, txUrl: null });
});

test("live status: damaged follower rows count as nobody, never as somebody", () => {
  const out = liveStatus([call()], [{ status: "active", entered: null }, { status: "active", entered: "7" }, { status: "active", entered: [7] }, { status: "active", entered: { "7": "abc" } }, { status: "active", entered: { "7": null } }] as never, []);
  assert.equal(out[0]!.followers, 0);
});

test("live status: the link is the newest successful opening of this coin and side after the call began", () => {
  const good = item({ signature: SIG_B, url: solscanTx(SIG_B), time: "2026-12-02T10:05:00.000Z" });
  const feed = [
    item({ signature: SIG_C, url: solscanTx(SIG_C), time: "2026-12-02T10:09:00.000Z", ok: false }),                       // failed
    item({ time: "2026-12-02T10:08:00.000Z", fill: { coin: "SOL", side: "short", action: "closed" } }),                  // a close
    item({ time: "2026-12-02T10:07:00.000Z", fill: { coin: "BTC", side: "short", action: "opened" } }),                  // another coin
    item({ time: "2026-12-02T10:06:00.000Z", fill: { coin: "SOL", side: "long", action: "opened" } }),                   // another side
    good,
    item({ time: "2026-12-02T09:00:00.000Z" }),                                                                          // before the call began
    item({ time: null }),                                                                                                // no time: cannot be placed
  ];
  assert.equal(liveStatus([call()], [], feed)[0]!.txUrl, solscanTx(SIG_B));
});

test("live status: newest call first, numbers kept exactly, nothing open gives an empty list", () => {
  const out = liveStatus([call({ id: 1, opened_at: "2026-12-01T00:00:00.000Z" }), call({ id: 2, symbol: "BTC", side: "LONG", opened_at: "2026-12-02T00:00:00.000Z", entry: 0.1419 })], [], []);
  assert.deepEqual(out.map((x) => x.id), [2, 1]);
  assert.equal(out[0]!.entry, 0.1419);
  assert.equal(out[0]!.side, "long");
  assert.deepEqual(liveStatus([], [{ status: "active", entered: { "1": 1 } }], []), []);
});

test("live status: a call that is not readable is left out", () => {
  const out = liveStatus([call({ side: "SIDEWAYS" }), call({ id: 3, entry: NaN }), call({ id: 4, symbol: "" }), null, "x"] as never, [], []);
  assert.equal(out.length, 0);
});
