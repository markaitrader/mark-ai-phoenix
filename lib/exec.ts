import type { Side } from "./types.js";
export type { Side };

/** Default stake is 100 % of the user's balance until the user picks a smaller share . */
export function budgetOf(balanceUsd: number, sharePct = 100): number {
  const s = Math.min(100, Math.max(0, sharePct));
  return Math.floor(balanceUsd * s) / 100;
}

export type Position = { coin: string; szi: number } | null;                       // szi > 0 long, < 0 short
export type ExOrder = { oid: number; coin: string; reduceOnly: boolean; isTrigger: boolean; triggerPx?: number; limitPx?: number; sz?: number; cloid?: string; /** customer accounts: this order carries Mark's signed id (undefined = not checked, e.g. the owner's account) */ mark?: boolean };

export type Action =
  | { type: "open"; coin: string; isBuy: boolean; size: number; limitPx: number }
  | { type: "placeStop"; coin: string; isBuy: boolean; size: number; triggerPx: number }
  | { type: "placeTp"; coin: string; isBuy: boolean; size: number; limitPx: number }
  | { type: "cancel"; coin: string; oid: number }
  | { type: "close"; coin: string; isBuy: boolean; size: number; limitPx: number };
