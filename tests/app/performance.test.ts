import { describe, expect, test } from "bun:test";
import { modelCurve, performance, sliceRange, thin, type CallLite } from "../../server/trading/performance";

const H = 3_600_000;
const calls: CallLite[] = [
  { id: 1, symbol: "BTC", side: "LONG", entry: 100, openedAt: 0, closedAt: 10 * H, closePx: 110, status: "closed" },
  { id: 2, symbol: "ETH", side: "SHORT", entry: 50, openedAt: 20 * H, closedAt: null, closePx: null, status: "open" },
];

describe("modelCurve", () => {
  test("a winning long, then an open short marked to the price", () => {
    const m = modelCurve(calls, { ETH: 45 }, 30 * H, 10_000);
    // call 1: notional 10,000 (a fifth at 5x), +10 % = +1,000, fees 4.5 + 4.5
    expect(m.points[2]!.v).toBeCloseTo(10_000 - 4.5 + 1000 - 4.5, 6);
    // call 2: notional = cash after call 1, short from 50 to 45 = +10 %
    const cash = 10_991 - 10_991 * 0.00045;
    expect(m.equity).toBeCloseTo(cash + 10_991 * 0.1, 6);
    expect(m.openCount).toBe(1);
    expect(m.exposure).toBeCloseTo(10_991 * 0.9, 6);
  });
  test("no calls, no curve", () => {
    expect(modelCurve([], {}, 0).points).toEqual([]);
  });
});

describe("sliceRange", () => {
  test("starts with the value at the range start", () => {
    const pts = [{ t: 0, v: 1 }, { t: 5 * H, v: 2 }, { t: 30 * H, v: 3 }];
    expect(sliceRange(pts, "D1", 30 * H)).toEqual([{ t: 6 * H, v: 2 }, { t: 30 * H, v: 3 }]);
    expect(sliceRange(pts, "ALL", 30 * H)).toBe(pts);
  });
});

describe("performance", () => {
  test("a recorded curve wins over the model, scaled to 1,000 USD at the window start", () => {
    const p = performance({ range: "ALL", nowMs: 30 * H, calls, mids: {}, curves: [{ source: "site", points: [{ t: 0, v: 10_000 }, { t: H, v: 11_000 }], exposureX: 2 }] });
    expect(p.source).toBe("site");
    expect(p.points).toEqual([{ t: 0, v: 1000 }, { t: H, v: 1100 }]);
    expect(p.valueUsd).toBeCloseTo(1100);
    expect(p.pnlUsd).toBeCloseTo(100);
    expect(p.pnlPct).toBeCloseTo(10);
    expect(p.exposureUsd).toBeCloseTo(2200);
  });
  test("a shorter window starts again at 1,000 USD", () => {
    const pts = [{ t: 0, v: 10_000 }, { t: 10 * H, v: 12_000 }, { t: 29 * H, v: 9_000 }];
    const p = performance({ range: "D1", nowMs: 30 * H, calls: [], mids: {}, curves: [{ source: "site", points: pts }] });
    expect(p.points[0]).toEqual({ t: 6 * H, v: 1000 });
    expect(p.valueUsd).toBeCloseTo(900);   // 10,000 at the window start, 9,000 now
    expect(p.since).toBe(6 * H);
  });
  test("without a curve the model is used", () => {
    const p = performance({ range: "ALL", nowMs: 30 * H, calls, mids: { ETH: 45 } });
    expect(p.source).toBe("model");
    expect(p.points[0]!.v).toBeCloseTo(1000);
  });
});

describe("thin", () => {
  test("keeps first and last", () => {
    const pts = Array.from({ length: 1000 }, (_, i) => ({ t: i, v: i }));
    const t = thin(pts, 10);
    expect(t).toHaveLength(10);
    expect(t[0]).toEqual({ t: 0, v: 0 });
    expect(t[9]).toEqual({ t: 999, v: 999 });
  });
});
