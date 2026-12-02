/**
 * Customer accounts that let Mark trade for them through a Hyperliquid AGENT wallet (trade only, cannot withdraw).
 * PURE helpers: no network, no database. The wiring is in lib/followers-io.ts.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { isAddress as isSolanaAddress } from "@solana/kit";

/** The exchange a customer row trades on. Rows without the column (old rows) are Hyperliquid. */
export type Exchange = "hyperliquid" | "phoenix";
export const exchangeOf = (x: { exchange?: unknown } | null | undefined): Exchange => (x?.exchange === "phoenix" ? "phoenix" : "hyperliquid");
/**
 * The account as it is stored and compared. Hyperliquid: a 0x address, lowercased (as always). Phoenix: a Solana address (case-sensitive base58),
 * NEVER lowercased: a lowercased base58 string is another key. Anything else is undefined.
 */
export function normAccountFor(ex: Exchange, s: string): string | undefined {
  const t = String(s ?? "").trim();
  if (ex === "hyperliquid") return /^0x[0-9a-fA-F]{40}$/.test(t) ? t.toLowerCase() : undefined;
  return !t.startsWith("0x") && isSolanaAddress(t) ? t : undefined;
}
/** How many Phoenix customers may follow at once (PHOENIX_MAX, default 10). Its own cap, separate from FOLLOW_MAX (Hyperliquid). */
export function phoenixMax(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.PHOENIX_MAX);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 10;
}
/**
 * The consent version a Phoenix customer must have agreed to (the text names Mark's fee of 0.05 % per fill through Flight). Phoenix has no
 * on-chain fee approval per customer, so this IS the approval: another version means no new trades (like an unapproved Hyperliquid fee).
 * The Phoenix sign-up (Task 6) stores exactly this value in consent_version.
 */
export const PHX_CONSENT_VERSION = "2026-11-28-phoenix-fee";

export type FollowerStatus = "pending" | "active" | "paused" | "revoked" | "expired";
/** The leverage a customer can choose for Mark's new entries on his own account. 5x is what everybody started with and what Mark himself trades. */
export const FOLLOW_LEVERAGES = [5, 7, 10] as const;
export const FOLLOW_DEFAULT_LEVERAGE = 5;
/**
 * The smallest daily loss limit (in % of the money Mark may use) that still lets Mark open trades at a leverage. One stopped trade costs
 * stake 20 % x leverage x stop 3 % (5x: 3 %, 7x: 4.2 %, 10x: 6 %, plus fees). A limit below one stop would block every entry, so at 7x and 10x
 * at least two stopped trades must fit. 5x keeps the old lowest limit.
 */
export const MIN_DAILY_LOSS_BY_LEVERAGE: Readonly<Record<number, number>> = { 5: 5, 7: 10, 10: 15 };
export function minDailyLossFor(leverage: number): number { return MIN_DAILY_LOSS_BY_LEVERAGE[leverage] ?? MIN_DAILY_LOSS_BY_LEVERAGE[FOLLOW_DEFAULT_LEVERAGE]; }
export const dailyLossTooLow = (leverage: number, maxDailyLossPct: number) =>
  maxDailyLossPct < minDailyLossFor(leverage) ? `At ${leverage}x the daily loss limit must be at least ${minDailyLossFor(leverage)} %. Below that, one or two stopped trades would already reach it and Mark would open no trades for you.` : null;
/** The leverage to use for a customer's new entries. Anything that is not exactly an allowed value (a missing or damaged field) is 5x: a bad value must never raise anybody's risk. */
export function leverageOf(x: { leverage?: unknown } | null | undefined): number {
  const v = Number(x?.leverage);
  return (FOLLOW_LEVERAGES as readonly number[]).includes(v) ? v : FOLLOW_DEFAULT_LEVERAGE;
}

export type Follower = {
  id: number;
  account: string;              // the customer's Hyperliquid address (lowercase) or Phoenix trader authority (Solana address, exact case)
  /** missing = Hyperliquid (rows from before the column) */
  exchange?: Exchange;
  consent_version?: string | null;
  /** Phoenix only: what the port must remember between runs (registry of Mark's order ids, pending stops, the day's start). See lib/phx-follow.ts */
  phx_state?: unknown;
  agent_address: string;
  agent_key_enc: string;
  status: FollowerStatus;
  share_pct: number;
  max_daily_loss_pct: number;
  entered: Record<string, number>;
  expires_at: string | null;
  consent_at?: string | null;
  /** the leverage this customer chose for Mark's NEW entries (5, 7 or 10; anything else counts as 5): see leverageOf */
  leverage?: number;
  /** the performance fee: the loop measures it about once a day and stops NEW trades when the due date has passed */
  fee_pct?: number; fee_since?: string | null; fee_hwm?: number; fee_due_at?: string | null; fee_checked_at?: string | null;
};

/**
 * Who the trading loop touches. ACTIVE: may open new trades. PAUSED: opens nothing new, but is still managed to the end (stop moves, take
 * profit, close when the call ends), because a customer who pauses with an open trade must not be left without management.
 * Past `expires_at` the agent authorization is gone on Hyperliquid, so the row is reported as expired and skipped.
 */
export function selectRunnable<T extends Pick<Follower, "status" | "expires_at" | "agent_key_enc">>(rows: T[], nowMs: number): { run: T[]; expired: T[] } {
  const run: T[] = [], expired: T[] = [];
  for (const r of rows) {
    if (r.status !== "active" && r.status !== "paused") continue;
    if (r.expires_at && Date.parse(r.expires_at) <= nowMs) { expired.push(r); continue; }
    if (!r.agent_key_enc) continue;                         // key deleted (revoke in progress): nothing to trade with
    run.push(r);
  }
  return { run, expired };
}

// ---------- encryption of the agent keys at rest (AES-256-GCM) ----------

/** The key must be exactly 64 hex characters. Surrounding whitespace (a trailing newline from a pasted value) is ignored. */
export function masterKeyValid(hex: string | undefined): boolean { return !!hex && /^[0-9a-fA-F]{64}$/.test(hex.trim()); }

function masterKey(hex: string | undefined): Buffer {
  if (!masterKeyValid(hex)) throw new Error("FOLLOW_MASTER_KEY must be 64 hex characters (32 bytes)");
  return Buffer.from(hex!.trim(), "hex");
}

/** The associated data: a Hyperliquid address lowercased (as always), a Solana address exactly as it is (base58 is case-sensitive). */
const aadOf = (account: string) => Buffer.from(!account.startsWith("0x") && isSolanaAddress(account) ? account : account.toLowerCase());

/** Format: v1.<iv>.<tag>.<ciphertext> (all base64url). The account address is bound in as associated data, so a key cannot be moved to another customer. */
export function encryptKey(plain: string, account: string, hex = process.env.FOLLOW_MASTER_KEY): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", masterKey(hex), iv);
  c.setAAD(aadOf(account));
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

export function decryptKey(enc: string, account: string, hex = process.env.FOLLOW_MASTER_KEY): string {
  const [v, iv, tag, ct] = enc.split(".");
  if (v !== "v1" || !iv || !tag || !ct) throw new Error("unknown key format");
  const authTag = Buffer.from(tag, "base64url");
  if (authTag.length !== 16) throw new Error("unknown key format");                       // a shortened tag would weaken the authentication
  const d = createDecipheriv("aes-256-gcm", masterKey(hex), Buffer.from(iv, "base64url"), { authTagLength: 16 });
  d.setAAD(aadOf(account));
  d.setAuthTag(authTag);
  return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
}

/** A stable address for this customer that nobody has a private key for (20 bytes of an HMAC under the master key). Used to replace Mark's agent on revoke. */
export function burnAddressFor(account: string, hex = process.env.FOLLOW_MASTER_KEY): `0x${string}` {
  return `0x${createHmac("sha256", masterKey(hex)).update(`burn:${account.toLowerCase()}`).digest("hex").slice(0, 40)}`;
}
