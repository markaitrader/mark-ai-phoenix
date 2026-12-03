import { describe, expect, test } from "bun:test";
import type { Call } from "@prisma/client";
import type { PhxPort } from "../../lib/phxexec-io";
import { sitePatch, type SiteCall } from "../../server/history/site";
import { phxWithdrawable } from "../../server/phoenix/view";
import { decide, expiredCalls, reconcileAccount, wantedStop } from "../../server/trading/reconcile";

const H = 3_600_000;
const call = (o: Partial<Call> = {}): Call => ({
  id: 7, chatId: "g", messageId: 1, symbol: "SOL", side: "LONG", entry: 100, stop: 97, tp1: 101.5, tp2: 103, tp3: 105, hitIdx: 0, status: "open",
  openedAt: new Date(0), closedAt: null, closePx: null, closeWhy: null, source: "telegram", pnlUsd: null, raw: "", ...o,
});

describe("expiredCalls", () => {
  test("only open calls from the group, after 7 days", () => {
    const cs = [call({ id: 1 }), call({ id: 2, source: "site" }), call({ id: 3, status: "closed" }), call({ id: 4, openedAt: new Date(2 * H) })];
    expect(expiredCalls(cs, 168 * H).map((c) => c.id)).toEqual([1]);
    expect(expiredCalls(cs, 168 * H - 1)).toEqual([]);
  });
});

describe("decide", () => {
  test("a closed call is closed on the account", () => expect(decide(call({ status: "closed" }), 1, [97])).toEqual({ kind: "close" }));
  test("nothing left of Mark's: stop or target filled", () => expect(decide(call(), 0, [])).toEqual({ kind: "gone" }));
  test("the stop is where it belongs", () => expect(decide(call(), 1, [97.01])).toEqual({ kind: "ok" }));
  test("a missing stop is put back", () => expect(decide(call(), 1, [])).toEqual({ kind: "stop", px: 97 }));
  test("after the first target the stop belongs just behind the entry", () => {
    expect(wantedStop(call({ hitIdx: 1 }))).toBe(99.5);
    expect(decide(call({ hitIdx: 1 }), 1, [97])).toEqual({ kind: "stop", px: 99.5 });
    expect(wantedStop(call({ side: "SHORT", stop: 103, hitIdx: 1 }))).toBe(100.5);
  });
});

/** A Phoenix account in memory: Mark's part per call, his orders, what was done. */
function fakePort(o: { net: Record<number, number>; stops?: { oid: number; callId: number; px: number }[]; revoked?: boolean; orphans?: string[] }) {
  const done: string[] = [];
  const port = {
    async checkAuthority() { if (o.revoked) throw new Error("revoked: Mark is no longer the position authority of this account"); },
    async markPart(id: number) { return { coin: "SOL", net: o.net[id] ?? 0, dir: 1 }; },
    async state() { return { position: null, openPositions: 1, orders: (o.stops ?? []).map((s) => ({ oid: s.oid, coin: "SOL", reduceOnly: true, isTrigger: true, triggerPx: s.px, mark: true })) }; },
    callOf: (oid: number) => o.stops?.find((s) => s.oid === oid)?.callId,
    async sweepOrphans() { return o.orphans ?? []; },
  };
  const io = {
    close: async (c: Call) => { done.push(`close ${c.id}`); return `closed ${c.id}`; },
    gone: async (c: Call) => { done.push(`gone ${c.id}`); },
    stop: async (c: Call, px: number) => { done.push(`stop ${c.id} ${px}`); return "ok"; },
  };
  return { port: port as unknown as PhxPort, io, done };
}

describe("reconcileAccount", () => {
  const calls = new Map([[7, call()], [8, call({ id: 8, status: "closed" })], [9, call({ id: 9, hitIdx: 1 })], [10, call({ id: 10 })]]);
  test("closes, notes, repairs and sweeps in one pass", async () => {
    const f = fakePort({ net: { 7: 1, 9: 2, 10: 0 }, stops: [{ oid: 1, callId: 7, px: 97 }, { oid: 2, callId: 9, px: 97 }], orphans: ["SOL: cancelled a leftover"] });
    const lines = await reconcileAccount(f.port, { 7: 1, 8: 1, 9: 2, 10: 1, 11: 1, 12: -1 }, calls, f.io);
    expect(f.done).toEqual(["close 8", "stop 9 99.5", "gone 10"]);   // 7 is fine, 11 unknown, 12 already over
    expect(lines).toContain("SOL: cancelled a leftover");
  });
  test("a revoke stops the pass before anything is done", async () => {
    const f = fakePort({ net: { 7: 1 }, revoked: true });
    await expect(reconcileAccount(f.port, { 7: 1, 8: 1 }, calls, f.io)).rejects.toThrow(/^revoked/);
    expect(f.done).toEqual([]);
  });
});

describe("sitePatch", () => {
  const site = (o: Partial<SiteCall>): SiteCall => ({ id: 1, symbol: "SOL", side: "LONG", entry: 100, stop: 97, status: "open", opened: "2026-11-01T00:00:00Z", closed: null, exit: null, usd: null, ...o });
  test("a close the group missed closes the group's copy", () => {
    expect(sitePatch({ status: "open", hitIdx: 0, pnlUsd: null }, site({ status: "stopped", closed: "2026-11-02T00:00:00Z", exit: 97, usd: -300, hit: 0 })))
      .toEqual({ status: "closed", closedAt: new Date("2026-11-02T00:00:00Z"), closePx: 97, closeWhy: "stopped", pnlUsd: -300 });
  });
  test("never reopens, never moves a target back", () => {
    expect(sitePatch({ status: "closed", hitIdx: 2, pnlUsd: 10 }, site({ status: "open", hit: 1, usd: 10 }))).toBeNull();
    expect(sitePatch({ status: "open", hitIdx: 0, pnlUsd: null }, site({ hit: 1 }))).toEqual({ hitIdx: 1 });
  });
});

describe("phxWithdrawable", () => {
  const tok = (ui: string) => ({ value: 0, decimals: 6, ui });
  test("Phoenix's own free amount, rounded down to the cent", () => {
    const raw = { snapshot: { subaccounts: [{ subaccountIndex: 1, margin: { withdrawableQuoteCollateral: tok("999") } }, { subaccountIndex: 0, margin: { withdrawableQuoteCollateral: tok("412.349"), initialMargin: tok("87.5") } }] } };
    expect(phxWithdrawable(raw)).toEqual({ freeUsd: 412.34, marginUsd: 87.5 });
  });
  test("unreadable is null, never a guess", () => {
    expect(phxWithdrawable({ snapshot: { subaccounts: [{ subaccountIndex: 0 }] } })).toBeNull();
    expect(phxWithdrawable(null)).toBeNull();
  });
});
