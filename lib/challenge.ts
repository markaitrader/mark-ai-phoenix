import type { Side } from "./types.js";

/** The public rules of Mark's challenge (published on the website). */
export const RULES = {
  start: 10_000,
  goal: 110_000,
  marginFrac: 0.2,
  leverage: 5,
  maxOpen: 5,
  feePerSide: 0.00045,
  stopPct: 0.03,
  tpPcts: [0.015, 0.03, 0.05] as const,
  maxHoldMs: 168 * 3_600_000,
} as const;

const STOP_BUFFER_PCT = 0.005;
const priceDecimals = (n: number): number => (n >= 1000 ? 1 : n >= 10 ? 3 : 4);

/** The stop price once the first target is behind a call: just behind the entry (0.5 %), never on the wrong side of it. */
export function stopAfterTp1(c: { entry: number; side: Side; opened_at?: string }): number {
  const v = c.entry * (1 + (c.side === "LONG" ? -1 : 1) * STOP_BUFFER_PCT);
  const px = Number(v.toFixed(priceDecimals(v)));
  return c.side === "LONG" ? Math.min(px, c.entry) : Math.max(px, c.entry);
}
