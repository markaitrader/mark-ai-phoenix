/** Read-only views of a customer's Phoenix trader state (HTTP snapshot) that lib/ does not have. PURE. */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const ui = (v: unknown): number => (isObj(v) && typeof v.ui === "string" && v.ui.trim() !== "" ? Number(v.ui) : NaN);

/**
 * What the customer can take out of the cross account (subaccount 0) right now, USD: Phoenix's own margin.withdrawableQuoteCollateral (the money
 * not needed as margin for open trades, after unsettled funding and the deposit lock). And what is held as initial margin. null = not readable.
 */
export function phxWithdrawable(raw: unknown): { freeUsd: number; marginUsd: number } | null {
  const subs = isObj(raw) && isObj(raw.snapshot) ? raw.snapshot.subaccounts : undefined;
  if (!Array.isArray(subs)) return null;
  const sub = subs.find((s) => isObj(s) && s.subaccountIndex === 0);
  const m = isObj(sub) && isObj(sub.margin) ? sub.margin : undefined;
  if (!m) return null;
  const free = ui(m.withdrawableQuoteCollateral), margin = ui(m.initialMargin);
  if (!Number.isFinite(free)) return null;
  const cents = (n: number) => Math.floor(Math.max(0, n) * 100) / 100;      // rounded down: never more than Phoenix would let go
  return { freeUsd: cents(free), marginUsd: Number.isFinite(margin) ? Math.round(Math.max(0, margin) * 100) / 100 : 0 };
}
