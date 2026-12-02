/**
 * The ids Phoenix shows us, read exactly (PURE, shared by the port lib/phxexec-io.ts and the fee book lib/phx-fees.ts).
 * Forms pinned on real mainnet data (tests/fixtures/phx-real/, reality check 2026-11-29).
 */

/**
 * A client order id read exactly, or null when there is none. FAIL CLOSED: only what Phoenix really returns is valid (orders_v2
 * `intended.clientOrderId`, reality check 2026-11-29): null / absent, or 32 hex characters WITHOUT 0x = the 16 bytes of the u128 as they stand in
 * the instruction, LITTLE-ENDIAN (e.g. "00000000000000004697aa24a2010000"). All zero = no id. Anything else (decimal text, "0x…", a JSON number,
 * a bigint, "", an object) throws: never a guessed id. No internal caller passes a bigint (the history is raw JSON), so none is accepted.
 */
export function parsePhxClientOrderId(c: unknown): bigint | null {
  if (c === null || c === undefined) return null;
  if (typeof c === "string" && /^[0-9a-f]{32}$/i.test(c)) {
    const v = BigInt("0x" + Buffer.from(c, "hex").reverse().toString("hex"));
    return v === 0n ? null : v;
  }
  throw new Error("Phoenix client order id present but not exactly readable");
}

export type PhxCondIdParts = { kind: "sl" | "tp"; assetId: number; index: number; leg: "gt" | "lt" };
/**
 * A conditional order id as the trader state shows it: `c{sl|tp}-{assetId}-{conditionalOrderIndex}-{gt|lt}` (e.g. "csl-1-2-lt"; confirmed against
 * the on-chain conditional-orders account: the middle number is the 1-based slot index, 1..191). Anything else: undefined (the caller refuses).
 */
export function parsePhxCondId(id: unknown): PhxCondIdParts | undefined {
  if (typeof id !== "string") return undefined;
  const m = /^c(sl|tp)-(\d{1,5})-(\d{1,3})-(gt|lt)$/.exec(id);
  if (!m) return undefined;
  const index = Number(m[3]);
  if (!Number.isInteger(index) || index < 1 || index > 191) return undefined;
  return { kind: m[1] as "sl" | "tp", assetId: Number(m[2]), index, leg: m[4] as "gt" | "lt" };
}

/** Which subaccount a history row belongs to: a non-negative integer, or undefined when the row does not say (the caller fails closed for it). */
export function phxRowSubaccount(r: Record<string, unknown>): number | undefined {
  const v = r.traderSubaccountIndex;
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/** A fired position conditional order (Mark's stop / take profit kind): exactly this instruction type in orders_v2, never a classic stop or a liquidation. */
export const PHX_COND_FILL = "ExecuteConditionalOrders";
