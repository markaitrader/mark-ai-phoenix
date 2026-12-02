// Flight (Phoenix builder) fee guard. Pure.
import { isAddress } from "@solana/kit";

export const PHX_FEE_BPS = 5;
export const PHX_MAX_FEE_BPS = 10;

export function assertFeeOk(bps: number): void {
  if (!Number.isFinite(bps) || bps < 0) throw new Error(`PHX fee invalid: ${bps}`);
  if (bps > PHX_MAX_FEE_BPS) throw new Error(`PHX fee above ceiling: ${bps} > ${PHX_MAX_FEE_BPS} bps`);
}

export function phxFeeBps(env: Record<string, string | undefined> = process.env): number {
  const raw = env.PHX_FEE_BPS;
  if (raw === undefined || raw.trim() === "") return PHX_FEE_BPS;
  const bps = Number(raw);
  assertFeeOk(bps);
  return bps;
}

export function phxBuilderAuthority(env: Record<string, string | undefined> = process.env): string | undefined {
  const v = env.PHX_BUILDER_AUTHORITY?.trim();
  return v && isAddress(v) ? v : undefined;
}
