/**
 * The reconcile loop: every few minutes Mark looks at every account he trades and makes it match the calls, whatever messages were missed.
 *
 *  - hold limit: a call from the group that is still open after RULES.maxHoldMs (7 days) is closed at the market (Mark's public rule).
 *  - a call that is closed (a close message, Mark's published record, the hold limit): Mark's part on the account is closed.
 *  - a call whose part is gone on chain (its stop or its target filled): it is noted, and Mark's leftover orders on it are left to sweepOrphans.
 *  - a call that is open with no stop of Mark's at the right price: the stop is put back (after the first target: just behind the entry).
 *  - orders Mark wanted gone that showed up again are cancelled; a taken-away permission pauses the customer (no more entries).
 *
 * Deposits and withdrawals need nothing here: every new entry is sized from the balance at that moment.
 */
import type { Call, Follower } from "@prisma/client";
import { RULES, stopAfterTp1 } from "../../lib/challenge.js";
import { flattenPhx, type PhxPort } from "../../lib/phxexec-io.js";
import { db } from "../db.js";
import { phx, withPort } from "../phoenix/deps.js";
import { closeCall, closeFor, markStopsOf, placeStopFor, recordFailure, setEntered, tradingReady } from "./engine.js";

type CallRow = Pick<Call, "id" | "symbol" | "side" | "entry" | "stop" | "hitIdx" | "status" | "openedAt" | "source">;

/** Open calls from the group that are past Mark's hold limit. PURE. Mark's published record is only shown, never traded, so never expired here. */
export function expiredCalls<T extends CallRow>(calls: T[], nowMs: number, maxHoldMs: number = RULES.maxHoldMs): T[] {
  return calls.filter((c) => c.status === "open" && c.source === "telegram" && nowMs - c.openedAt.getTime() >= maxHoldMs);
}

/** Where the stop of an open call belongs: the call's own, or just behind the entry once the first target is reached. PURE. */
export const wantedStop = (c: Pick<Call, "entry" | "side" | "stop" | "hitIdx">) =>
  c.hitIdx >= 1 ? stopAfterTp1({ entry: c.entry, side: c.side as "LONG" | "SHORT" }) : c.stop;

const near = (a: number, b: number) => Math.abs(a / b - 1) < 1e-3;

export type Step = { kind: "close" } | { kind: "gone" } | { kind: "stop"; px: number } | { kind: "ok" };

/** What one of Mark's trades on an account needs. PURE. `net`: what Mark still owns of it; `stops`: the trigger prices of his stops for it. */
export function decide(c: Pick<Call, "status" | "entry" | "side" | "stop" | "hitIdx">, net: number, stops: number[]): Step {
  if (c.status !== "open") return { kind: "close" };
  if (!(net > 0)) return { kind: "gone" };
  const px = wantedStop(c);
  return stops.some((s) => near(s, px)) ? { kind: "ok" } : { kind: "stop", px };
}

export type ReconcileIo = {
  close(call: Call): Promise<string>;
  gone(call: Call, size: number): Promise<void>;
  stop(call: Call, px: number): Promise<string>;
};

/** One account, under its lease. Returns one line per thing done. A revoke throws (the caller pauses the customer). */
export async function reconcileAccount(port: PhxPort, entered: Record<string, number>, calls: Map<number, Call>, io: ReconcileIo): Promise<string[]> {
  await port.checkAuthority();
  const out: string[] = [];
  for (const [key, size] of Object.entries(entered)) {
    const id = Number(key), call = calls.get(id);
    if (!(size > 0) || !call) continue;
    if (call.status !== "open") { out.push(await io.close(call)); continue; }
    const part = await port.markPart(id, call.openedAt.getTime() - 60_000);
    const st = part.net > 0 ? await port.state(call.symbol) : null;
    const step = decide(call, part.net, st ? markStopsOf(port, call, st.orders).map((o) => o.triggerPx!) : []);
    if (step.kind === "gone") { await io.gone(call, size); out.push(`call #${id}: closed on Phoenix (stop or target)`); }
    else if (step.kind === "stop") out.push(`call #${id}: stop put back at ${step.px}: ${await io.stop(call, step.px)}`);
  }
  out.push(...(await port.sweepOrphans()));
  return out;
}

let running = false;

/** One pass over the hold limit and every account. Never two at once; an account another run holds is left for the next pass. */
export async function reconcileAll(nowMs = Date.now()): Promise<void> {
  if (running || !tradingReady()) return;
  running = true;
  try {
    const open = await db.call.findMany({ where: { status: "open" } });
    for (const c of expiredCalls(open, nowMs)) {
      const mid = await phx().http.mid(c.symbol).catch(() => undefined);
      await closeCall(c, "timeout", mid, new Date(nowMs), true);
    }
    const followers = await db.follower.findMany({ where: { exchange: "phoenix", status: { in: ["active", "paused"] }, agentKeyEnc: { not: "" } } });
    const ids = new Set(followers.flatMap((f) => Object.entries((f.entered ?? {}) as Record<string, number>).filter(([, v]) => v > 0).map(([k]) => Number(k))));
    const calls = new Map((await db.call.findMany({ where: { id: { in: [...ids] } } })).map((c) => [c.id, c]));
    for (const f of followers) await reconcileFollower(f, calls);
  } catch (e) {
    console.warn("[reconcile]", String((e as Error)?.message ?? e).slice(0, 200));
  } finally { running = false; }
}

async function reconcileFollower(f: Follower, calls: Map<number, Call>) {
  try {
    const lines = await withPort(f.account, (port, entered) => {
      const row: Follower = { ...f, entered };
      return reconcileAccount(port, entered, calls, {
        close: (call) => closeFor(row, port, call),
        stop: (call, px) => placeStopFor(row, port, call, px),
        gone: async (call, size) => {
          const r = await flattenPhx(port, { [call.id]: size }, call.symbol);   // Mark's leftover orders of the call (its other exit) go
          if (!r.flat) throw new Error(`call #${call.id}: leftover orders not gone yet: ${r.text}`);
          await setEntered(f.account, call.id, -1);
          await db.followerTrade.create({ data: { account: f.account, callId: call.id, symbol: call.symbol, side: call.side.toLowerCase(), action: "closed", size, note: "stop or target filled on Phoenix" } });
        },
      });
    }, false);
    if (lines.length) {
      console.log(`[reconcile] ${f.account.slice(0, 4)}…: ${lines.join("; ").slice(0, 300)}`);
      await db.follower.update({ where: { account: f.account }, data: { lastRunAt: new Date(), lastNote: lines.join("; ").slice(0, 300), lastError: null } });
    }
  } catch (e) {
    if (String((e as Error)?.message ?? e).startsWith("busy")) return;   // a call is being traded there right now: next pass
    await recordFailure(f.account, e);
  }
}

/** Runs a pass now (catches up on what happened while the server was down), then every `everyMs`. */
export function startReconcile(everyMs = 3 * 60_000): void {
  void reconcileAll();
  setInterval(() => void reconcileAll(), everyMs);
}
