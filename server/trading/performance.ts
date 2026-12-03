/**
 * The performance chart. PURE. Two sources:
 *  - snapshots of Mark's own Phoenix account equity (MARK_PHX_AUTHORITY), when there are any: the real curve;
 *  - Mark's published challenge equity (markaitrader.com/api/site);
 *  - otherwise a model vault of RULES.start USD that takes every call with Mark's public rules (a fifth of the vault as margin at 5x,
 *    fees on both sides), closed at the price the call closed at and marked to the current price while open.
 */
import { RULES } from "../../lib/challenge.js";

export type Range = "D1" | "W1" | "M1" | "ALL";
export const RANGE_MS: Record<Range, number> = { D1: 86_400_000, W1: 7 * 86_400_000, M1: 30 * 86_400_000, ALL: Infinity };

export type CallLite = { id: number; symbol: string; side: "LONG" | "SHORT"; entry: number; openedAt: number; closedAt: number | null; closePx: number | null; status: string };
export type Point = { t: number; v: number };
export type Perf = { points: Point[]; valueUsd: number; pnlUsd: number; pnlPct: number; since: number | null; exposureUsd: number; exposureX: number; openCount: number; source: "account" | "site" | "model" };

const dir = (s: "LONG" | "SHORT") => (s === "LONG" ? 1 : -1);

/** The model vault over time: one point at the start, one per open and close, one now. */
export function modelCurve(calls: CallLite[], mids: Record<string, number | undefined>, nowMs: number, start: number = RULES.start) {
  const ordered = [...calls].sort((a, b) => a.openedAt - b.openedAt);
  type Ev = { t: number; kind: "open" | "close"; c: CallLite };
  const evs: Ev[] = [];
  for (const c of ordered) {
    evs.push({ t: c.openedAt, kind: "open", c });
    if (c.status === "closed" && c.closedAt !== null && c.closePx !== null) evs.push({ t: c.closedAt, kind: "close", c });
  }
  evs.sort((a, b) => a.t - b.t || (a.kind === "close" ? -1 : 1));
  let cash = start;
  const notional = new Map<number, number>();          // call -> notional at entry
  const points: Point[] = [];
  if (evs.length) points.push({ t: evs[0]!.t - 1, v: start });
  for (const e of evs) {
    if (e.kind === "open") {
      if (notional.size >= RULES.maxOpen) continue;       // Mark's rules: at most 5 open at once
      const n = Math.max(0, cash) * RULES.marginFrac * RULES.leverage;
      notional.set(e.c.id, n);
      cash -= n * RULES.feePerSide;
    } else {
      const n = notional.get(e.c.id);
      if (n === undefined) continue;
      cash += n * dir(e.c.side) * (e.c.closePx! / e.c.entry - 1) - n * RULES.feePerSide;
      notional.delete(e.c.id);
    }
    points.push({ t: e.t, v: cash });
  }
  let open = 0, exposure = 0;
  for (const [id, n] of notional) {
    const c = ordered.find((x) => x.id === id)!;
    const px = mids[c.symbol];
    const ratio = px && px > 0 ? px / c.entry : 1;
    open += n * dir(c.side) * (ratio - 1);
    exposure += n * ratio;
  }
  const equity = cash + open;
  if (evs.length) points.push({ t: nowMs, v: equity });
  return { points, equity, exposure, openCount: notional.size, since: evs.length ? evs[0]!.t : null };
}

/** The part of a curve inside a range, starting with its value at the range's start (so the P&L of the range is last minus first). */
export function sliceRange(points: Point[], range: Range, nowMs: number): Point[] {
  if (range === "ALL" || !points.length) return points;
  const from = nowMs - RANGE_MS[range];
  const inside = points.filter((p) => p.t >= from);
  const before = [...points].reverse().find((p) => p.t < from);
  return before ? [{ t: from, v: before.v }, ...inside] : inside;
}

/** What the chart starts with: 1,000 USD put in at the start of the chosen window. */
export const BASE_USD = 1000;

export type Curve = { source: Perf["source"]; points: Point[]; exposureX?: number };

/**
 * The curve that is shown: Mark's own Phoenix account when it was recorded, else his published equity (markaitrader.com), else the model.
 * Then rescaled so that the window starts at BASE_USD: every point is what 1,000 USD put in at that moment would be worth.
 */
export function performance(o: { range: Range; nowMs: number; calls: CallLite[]; mids: Record<string, number | undefined>; curves?: Curve[] }): Perf {
  const model = modelCurve(o.calls, o.mids, o.nowMs);
  const usable = (o.curves ?? []).map((c) => ({ ...c, points: c.points.filter((p) => Number.isFinite(p.v) && p.v > 0).sort((a, b) => a.t - b.t) })).find((c) => c.points.length >= 2);
  const curve: Curve = usable ?? { source: "model", points: model.points, exposureX: model.equity > 0 ? model.exposure / model.equity : 0 };
  const pts = sliceRange(curve.points, o.range, o.nowMs);
  const first = pts[0]?.v ?? 0;
  const scaled = first > 0 ? pts.map((p) => ({ t: p.t, v: (p.v / first) * BASE_USD })) : [];
  const last = scaled[scaled.length - 1]?.v ?? BASE_USD;
  const x = curve.exposureX ?? (model.equity > 0 ? model.exposure / model.equity : 0);
  return {
    points: scaled,
    valueUsd: scaled.length ? last : BASE_USD,
    pnlUsd: scaled.length ? last - BASE_USD : 0,
    pnlPct: scaled.length ? (last / BASE_USD - 1) * 100 : 0,
    since: scaled[0]?.t ?? null,
    exposureUsd: x * (scaled.length ? last : BASE_USD),
    exposureX: x,
    openCount: model.openCount,
    source: curve.source,
  };
}

/** At most `max` points, keeping the first and last (the chart never needs more than its pixel width). */
export function thin(points: Point[], max = 400): Point[] {
  if (points.length <= max) return points;
  const step = (points.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => points[Math.round(i * step)]!);
}
