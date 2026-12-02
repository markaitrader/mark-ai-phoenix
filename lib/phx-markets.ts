// Phoenix perp market metadata + sizing helpers (pure). Price/tick math wraps the SDK helpers.
import { priceUsdToTicksWithMarketParams, ticksToUsdWithMarketParams } from "@ellipsis-labs/rise";

/** `assetId`: Phoenix's asset index of the market (also inside its conditional order ids), when the markets list carries it. */
export type PhxMarket = { symbol: string; tickSize: number; baseLotsDecimals: number; maxLeverage: number; assetId?: number };

/** GET /v1/view/exchange/markets -> Map keyed by Mark symbol (Phoenix symbols are plain, e.g. "BTC"). Never throws. */
export function parseMarkets(json: unknown): Map<string, PhxMarket> {
  const out = new Map<string, PhxMarket>();
  if (!Array.isArray(json)) return out;
  for (const m of json) {
    if (!m || typeof m !== "object") continue;
    const r = m as Record<string, unknown>;
    const tiers = r.leverageTiers;
    const maxLeverage = Array.isArray(tiers) ? Number((tiers[0] as { maxLeverage?: unknown } | undefined)?.maxLeverage) : NaN;
    if (typeof r.symbol !== "string" || !r.symbol) continue;
    if (!Number.isFinite(Number(r.tickSize)) || Number(r.tickSize) <= 0) continue;
    if (!Number.isInteger(r.baseLotsDecimals) || (r.baseLotsDecimals as number) < 0) continue;
    if (!Number.isFinite(maxLeverage) || maxLeverage <= 0) continue;
    const symbol = r.symbol.toUpperCase();
    out.set(symbol, { symbol, tickSize: Number(r.tickSize), baseLotsDecimals: r.baseLotsDecimals as number, maxLeverage, ...(Number.isSafeInteger(r.assetId) && (r.assetId as number) >= 0 ? { assetId: r.assetId as number } : {}) });
  }
  return out;
}

export const szDecimalsOf = (m: PhxMarket): number => m.baseLotsDecimals;

/** Base units -> base lots: true floor (never rounds up into a bigger position); only float noise (<1e-9) snaps to the nearest lot. */
export function toBaseLots(size: number, m: PhxMarket): bigint {
  const x = size * 10 ** m.baseLotsDecimals;
  if (!Number.isFinite(x) || x <= 0) return 0n;
  const r = Math.round(x);
  return BigInt(Math.abs(x - r) < 1e-9 ? r : Math.floor(x));
}

/** USD price -> ticks, rounded to nearest tick (SDK conversion). Non-finite or non-positive price -> undefined. */
export function toTicks(px: number, m: PhxMarket): bigint | undefined {
  if (!Number.isFinite(px) || px <= 0) return undefined;
  const t = BigInt(priceUsdToTicksWithMarketParams(px, m, "nearest"));
  return t > 0n ? t : undefined;                         // below half a tick: never a zero price
}

/** Ticks -> USD price (SDK conversion). */
export function fromTicks(t: bigint, m: PhxMarket): number {
  return ticksToUsdWithMarketParams(t, m);
}

/**
 * USD price -> ticks, rounded in a chosen direction ("up" = ceil, "down" = floor). A price that is already on a tick (up to float noise
 * of 1e-9 relative) stays on that tick. Bad price, or a price below one tick, -> undefined (the caller refuses the order).
 */
export function toTicksDir(px: number, m: PhxMarket, dir: "up" | "down"): bigint | undefined {
  if (!Number.isFinite(px) || px <= 0) return undefined;
  const near = BigInt(priceUsdToTicksWithMarketParams(px, m, "nearest"));
  if (near > 0n && Math.abs(fromTicks(near, m) - px) <= Math.abs(px) * 1e-9) return near;
  const t = BigInt(priceUsdToTicksWithMarketParams(px, m, dir === "up" ? "ceil" : "floor"));
  return t > 0n ? t : undefined;
}

/**
 * Stop and take profit prices round in the SAFE direction, never to the nearest tick: a long's stop UP (toward the entry, tighter),
 * a short's stop DOWN, a long's take profit DOWN, a short's take profit UP (both a little short of the target, so they fill).
 */
export function protectiveTicks(kind: "stop" | "tp", positionLong: boolean, px: number, m: PhxMarket): bigint | undefined {
  const up = kind === "stop" ? positionLong : !positionLong;
  return toTicksDir(px, m, up ? "up" : "down");
}
