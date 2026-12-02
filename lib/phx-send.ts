/**
 * What every server-signed Solana transaction of Mark's on Phoenix carries and how long Mark waits for it (pure, no network).
 *
 *  - SOLANA_RPC_URL is MANDATORY for everything Phoenix that reads the chain for decisions or sends (the port, the sign-up API, the fee cron,
 *    the proof's `send` / `recover`). There is NO silent fallback to the public api.mainnet-beta endpoint: it rate-limits hard and drops
 *    transactions under load, and a dropped stop is a customer without protection. Missing = Phoenix is not open / a clear error.
 *  - Compute budget: every transaction Mark's fee payer signs starts with exactly SetComputeUnitLimit + SetComputeUnitPrice (built here). The
 *    port's instruction check accepts exactly these two at the front and refuses any other Compute Budget instruction.
 *  - Confirmation: Mark waits at most PHX_CONFIRM_WAIT_MS for "confirmed" (a cron run must not hang a minute on one transaction).
 */
import type { Instruction } from "@solana/kit";

export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
/**
 * Compute units per transaction. 400 000 = twice Solana's implicit default for a one-instruction transaction (200 000 per instruction) and the
 * implicit budget the two-instruction "create conditional-orders account + place stop" transaction had before. A Flight proxy (Flight -> Phoenix
 * CPI) that matches against several resting orders costs more than a plain order; running out of units fails the transaction (a stop not placed),
 * while a higher limit only raises the priority fee bound (limit x price). Override with PHX_CU_LIMIT once `simulate` showed the real use.
 */
export const PHX_CU_LIMIT = 400_000;
/** Priority fee in micro-lamports per compute unit: 20 000 x 400 000 CU = 8 000 lamports (0.000008 SOL) at most per transaction. PHX_CU_PRICE_MICROLAMPORTS overrides. */
export const PHX_CU_PRICE_MICROLAMPORTS = 20_000;
/** Ceilings for the env overrides (Solana's own max per transaction; a price that cannot cost more than ~0.0014 SOL at the max limit). */
export const PHX_CU_LIMIT_MAX = 1_400_000;
export const PHX_CU_PRICE_MAX = 1_000_000;
/** How long Mark waits for a sent transaction to reach "confirmed". */
export const PHX_CONFIRM_WAIT_MS = 20_000;
export const PHX_CONFIRM_STEP_MS = 1_500;

export type PhxComputeBudget = { unitLimit: number; microLamports: number };

const intIn = (v: string | undefined, lo: number, hi: number, dflt: number): number => {
  if (v === undefined || v.trim() === "") return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`compute budget setting out of range (${lo}..${hi}): ${String(v).slice(0, 20)}`);
  return n;
};
/** The compute budget from the env (PHX_CU_LIMIT, PHX_CU_PRICE_MICROLAMPORTS), defaults above. A bad value throws (never a silent default). */
export function phxComputeBudget(env: Record<string, string | undefined> = process.env): PhxComputeBudget {
  return { unitLimit: intIn(env.PHX_CU_LIMIT, 50_000, PHX_CU_LIMIT_MAX, PHX_CU_LIMIT), microLamports: intIn(env.PHX_CU_PRICE_MICROLAMPORTS, 0, PHX_CU_PRICE_MAX, PHX_CU_PRICE_MICROLAMPORTS) };
}

/** [SetComputeUnitLimit, SetComputeUnitPrice] (Compute Budget program, no accounts): tag 2 + u32 LE, tag 3 + u64 LE. */
export function computeBudgetIxs(cb: PhxComputeBudget): Instruction[] {
  const limit = new Uint8Array(5); limit[0] = 2; new DataView(limit.buffer).setUint32(1, cb.unitLimit, true);
  const price = new Uint8Array(9); price[0] = 3; new DataView(price.buffer).setBigUint64(1, BigInt(cb.microLamports), true);
  return [
    { programAddress: COMPUTE_BUDGET_PROGRAM as never, accounts: [], data: limit },
    { programAddress: COMPUTE_BUDGET_PROGRAM as never, accounts: [], data: price },
  ] as Instruction[];
}
export const isComputeBudgetIx = (ix: Instruction): boolean => String(ix.programAddress) === COMPUTE_BUDGET_PROGRAM;
/** Byte-for-byte the same instruction (program, accounts, data). */
export function sameIx(a: Instruction, b: Instruction): boolean {
  if (String(a.programAddress) !== String(b.programAddress)) return false;
  const aa = a.accounts ?? [], ba = b.accounts ?? [];
  if (aa.length !== ba.length || aa.some((x, i) => x.address !== ba[i]!.address || x.role !== ba[i]!.role)) return false;
  const ad = a.data ?? new Uint8Array(), bd = b.data ?? new Uint8Array();
  return ad.length === bd.length && Array.prototype.every.call(ad, (x: number, i: number) => x === bd[i]);
}

/** The Solana RPC for Phoenix: SOLANA_RPC_URL (http/https), else undefined. Never a public default. */
export function phxRpcUrl(env: Record<string, string | undefined> = process.env): string | undefined {
  const v = String(env.SOLANA_RPC_URL ?? "").trim();
  return /^https?:\/\/\S+$/i.test(v) ? v : undefined;
}
export const PHX_RPC_MISSING = "SOLANA_RPC_URL missing: Phoenix needs its own (paid) Solana RPC, there is no public fallback";
export function requirePhxRpcUrl(env: Record<string, string | undefined> = process.env): string {
  const u = phxRpcUrl(env);
  if (!u) throw new Error(PHX_RPC_MISSING);
  return u;
}

export type SigStatus = { err?: unknown; confirmationStatus?: string | null } | null | undefined;
/**
 * Waits until the signature is "confirmed" (or finalized), at most `maxMs`. Throws on an on-chain error and when the time is up (the caller
 * then does not know whether it landed: a sent stop stays pending, nothing is assumed gone).
 */
export async function waitConfirmed(status: (sig: string) => Promise<SigStatus>, sig: string, o: { maxMs?: number; stepMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<string> {
  const maxMs = o.maxMs ?? PHX_CONFIRM_WAIT_MS, step = o.stepMs ?? PHX_CONFIRM_STEP_MS;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let waited = 0; waited < maxMs;) {
    await sleep(step); waited += step;
    const st = await status(sig);
    if (st?.err) throw new Error(`transaction failed on chain: ${JSON.stringify(st.err, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") return sig;
  }
  throw new Error(`transaction not confirmed within ${Math.round(maxMs / 1000)} s: ${sig}`);
}
