import { FOLLOW_DEFAULT_LEVERAGE } from "./followers.js";

export type Network = "mainnet" | "testnet";
export type FollowStatus = "pending" | "active" | "paused" | "revoked" | "expired";
export const PENDING_TTL_MS = 15 * 60_000;          // time to sign after start()
export const SESSION_MS = 60 * 60_000;
export const ACTION_MS = 5 * 60_000;
export const BOUNDS = { sharePct: [1, 100], maxDailyLossPct: [5, 50] } as const;

export type FollowRow = {
  entered: Record<string, number>; last_note: string | null; last_run_at: string | null; last_error: string | null; last_error_at?: string | null;
  account: string; agent_address: string; agent_key_enc: string; agent_name: string; nonce: number; sig_chain_id: string;
  status: FollowStatus; share_pct: number; max_daily_loss_pct: number; expires_at: string | null;
  /** the leverage the customer chose for Mark's new entries (5, 7 or 10) and when he confirmed the risk of a higher one */
  leverage?: number; leverage_ack_at?: string | null;
  consent_at: string | null; consent_version: string | null; created_at: string;
  /** the performance fee: rate kept for the customer, where profit counting starts, the high-water mark, when payment is due */
  ip_hash?: string | null;
  fee_pct: number; fee_since: string | null; fee_hwm: number; fee_due_at: string | null; fee_due_amount: number; fee_checked_at: string | null;
};

export type PaymentRow = {
  account: string; amount: number; fee_pct: number; profit_total: number; hwm_before: number; hwm_after: number; destination: string;
  time_ms: number; status: "pending" | "paid" | "failed" | "expired"; note: string | null; created_at: string; paid_at: string | null;
};

export type Renewal = { agent_address: string; agent_key_enc: string; agent_name: string; nonce: number; sig_chain_id: string; expires_at: string; created_at: number };

export type FollowStore = {
  get(account: string): Promise<FollowRow | null>;
  /** Insert or replace a PENDING row. Must refuse (return false) when the account is active or paused. */
  savePending(row: Pick<FollowRow, "account" | "agent_address" | "agent_key_enc" | "agent_name" | "nonce" | "sig_chain_id" | "expires_at"> & { share_pct?: number; fee_pct?: number; leverage?: number; leverage_ack_at?: string | null }, nowIso: string): Promise<boolean>;
  update(account: string, patch: Partial<FollowRow>): Promise<void>;
  /** pending -> active, but only if the row still holds THIS agent (a newer start() may have replaced it). Returns whether it changed. */
  activate(account: string, agentAddress: string, patch: Partial<FollowRow>): Promise<boolean>;
  /** Number of accounts that count against the beta cap (active, paused, and fresh pending). */
  /** active / paused / fresh pending rows of ONE exchange (default Hyperliquid) */
  countOpen(sinceIso: string, exchange?: "hyperliquid" | "phoenix"): Promise<number>;
  /** payments of the performance fee. A new request replaces an older PENDING one of the same account. */
  createPayment(p: Omit<PaymentRow, "status" | "note" | "created_at" | "paid_at">, nowIso: string): Promise<void>;
  getPayment(account: string, timeMs: number): Promise<PaymentRow | null>;
  /** Requests of this account that were never marked paid (pending or expired) since the given time: a transfer may still have gone through for one of them. */
  openPayments(account: string, sinceIso: string): Promise<PaymentRow[]>;
  updatePayment(account: string, timeMs: number, patch: Partial<PaymentRow>): Promise<void>;
  /** transaction hashes already used to prove a payment of this account (one transfer proves one payment) */
  usedHashes(account: string): Promise<string[]>;
  /** An OTHER customer whose performance fee is overdue and who is linked to this one (same connection, or a wallet this one has exchanged funds with). null when nobody. */
  findOverdue(account: string, ipHash: string | null, linked: string[], nowIso: string): Promise<string | null>;
  /**
   * Replace the agent key of a row ONLY IF it still holds `expectedAgent` and is still active, paused or expired (compare and set). Returns whether it changed.
   * A stop, an expiry or another renewal that happened while the customer was signing makes it fail instead of bringing a stopped customer back to life.
   */
  swapAgent(account: string, expectedAgent: string, patch: Partial<FollowRow>): Promise<boolean>;
  /** The balance of the account when the customer joined (the start of his own home page). null = not recorded (customers from before). */
  getStart(account: string): Promise<number | null>;
  saveStart(account: string, balance: number | null): Promise<void>;
  /** The name a customer chose for himself (shown only to him). null = none. */
  getName(account: string): Promise<string | null>;
  saveName(account: string, name: string | null): Promise<void>;
  /** A renewal of the agent key that is waiting for the customer's signature (the old key keeps working until it is confirmed). null clears it. */
  getRenewal(account: string): Promise<Renewal | null>;
  saveRenewal(account: string, r: Renewal | null): Promise<void>;
  /** The highest high-water mark of any PAID payment of this account: the payment row is written first, so it is the truth if the account row lags. */
  paidHwm(account: string): Promise<number>;
};



export class FollowError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export const FULL_GROUP_TEXT = "All spots of the first group are taken for now. The next spots open within the next 24 hours. Watch Mark's channel, nothing was approved and nothing was changed.";

/** What the wallet signs for a settings change. With a leverage in it, the leverage (and a confirmed risk) is part of the signed text. Without one the text is the old one. */
export const settingsValue = (sharePct: number, maxDailyLossPct: number, leverage?: number, riskAck?: boolean) =>
  `share=${sharePct};loss=${maxDailyLossPct}` + (leverage === undefined ? "" : `;lev=${leverage}${riskAck ? ";risk=ack" : ""}`);
