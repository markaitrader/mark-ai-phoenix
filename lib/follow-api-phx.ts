/**
 * Customer sign-up API for "Follow Mark" on Phoenix (Solana perps). PURE core like lib/follow-api.ts: no network, no database, no clock of its own.
 * Everything outside comes in through `PhxDeps`. Requests reach it only with `exchange: "phoenix"` (api/follow.ts); everything else is Hyperliquid.
 *
 * Who signs what (the server NEVER signs for the customer):
 *  - sign-in and every management call: the customer's wallet signs a TEXT message (ed25519, verified here against his base58 address).
 *  - deposit, delegate (Mark's key becomes the position authority), revoke (his own wallet becomes it again), withdraw: UNSIGNED transactions,
 *    the customer's wallet is fee payer and the only signer, it signs and sends them itself. lib/phx-tx.ts refuses any other shape.
 *  - onboarding of a Phoenix trader account (new, or existing without DepositCollateral) through Phoenix's PUBLIC onboarding API (as in the
 *    proof run): Mark's fee payer pays and signs partially, Phoenix's own onboarder co-signs and sends; the customer does not sign it.
 *  - Mark's per-customer key: created here, stored encrypted, signs nothing in this file. The trading loop uses it (lib/followers-io.ts).
 *
 * Rules that matter for safety:
 *  - active only once the chain itself shows Mark's key as the position authority (confirm), never on the page's word.
 *  - Stop closes Mark's parts first (flattenPhx) and hands out the revoke transaction ONLY when nothing of Mark's is left (flat, no order id of
 *    Mark's, no cancel waiting). The key and the stored state are deleted ONLY after the chain shows that Mark is no longer the position authority
 *    AND nothing of Mark's is left. Otherwise everything is kept and the customer is told plainly.
 *  - a 1-hour session signature for reads, a fresh (5 minutes) signature that can be used ONCE for start / pause / resume / settings / stop / withdraw.
 */
import { AccountRole, address, getBase58Encoder, getPublicKeyFromAddress, verifySignature, type KeyPairSigner, type SignatureBytes } from "@solana/kit";
import { ACTION_MS, BOUNDS, FULL_GROUP_TEXT, FollowError, PENDING_TTL_MS, SESSION_MS, settingsValue, type FollowStatus, type Network } from "./follow-api.js";
import { FOLLOW_DEFAULT_LEVERAGE, FOLLOW_LEVERAGES, MIN_DAILY_LOSS_BY_LEVERAGE, PHX_CONSENT_VERSION, dailyLossTooLow, leverageOf, normAccountFor } from "./followers.js";
import { PHX_FEE_BPS, PHX_MAX_FEE_BPS } from "./phx-fee.js";
import { shortAccount } from "./phx-follow.js";
import { stopAfterTp1 } from "./challenge.js";
import { flattenPhx, PHX_MIN_FEE_PAYER_SOL, PHX_REVOKE_RECHECK_MS, type PhxPort } from "./phxexec-io.js";
import { PHX_MIN_DEPOSIT_USDC, PhxOnboardRefused, PhxWalletChangedTx, USDC_DECIMALS, packCustomerTxs, phxMinUsedUsdc, phxTooSmall, usdcBaseUnits, usdcText, type PhxTxBuilder } from "./phx-tx.js";

export type { PhxTxBuilder } from "./phx-tx.js";

/**
 * Owner 29.11.2026 ("Kunde überweist SOL"): the customer pays the opening of his Phoenix account himself, as a plain SOL transfer to Mark's fee
 * payer (his wallet signs and sends it like any of his transactions); Mark's fee payer then opens the account through Phoenix's onboarding API
 * (the path proven on 29.11.). A customer-signed opening is not possible: Phantom adds guard instructions while signing and Phoenix refuses any
 * opening that differs from its own ("unexpected_register_trader_instruction", owner's test). 0.03 SOL: the first opening cost 0.028.
 *
 * Owner 02.12.2026 ("creation fees are paid by the user, not by our fee payer"): start now offers first the opening with the customer's wallet
 * as fee payer (`opening`: his wallet only SIGNS it, the server checks it is unchanged and hands it to Phoenix, phxOpenSigned). The payment
 * above (`pay`) stays as the fallback for wallets that change what they sign; it is only offered while Mark's fee payer could open the account.
 */
export const PHX_OPENING_LAMPORTS = 30_000_000;
/** The customer's wallet needs this much SOL before an opening is asked for: the payment plus the network fees of his next transactions. */
export const PHX_ONBOARD_CUSTOMER_SOL = 0.04;
export const NEED_SOL_ACCOUNT_TEXT = `You need a little SOL for network fees and the one-time opening of your Phoenix account: please keep at least ${PHX_ONBOARD_CUSTOMER_SOL} SOL in this wallet, then press start again. Nothing was paid or approved.`;
/** Mark's fee payer must hold this much (with the customer's payment counted) to pay the rent of an opening: 0.028 measured, plus fees. */
export const PHX_ONBOARD_MIN_SOL = 0.035;
/** A payment for an opening is taken only this long after it landed. */
export const PHX_PAYMENT_MAX_AGE_MS = 2 * 60 * 60_000;
/** The customer's wallet pays the network fees of his own transactions: below this Mark spends nothing on him (no onboarding, no key, no row). */
export const PHX_CUSTOMER_MIN_SOL = 0.01;
export const NEED_SOL_TEXT = `You need a little SOL for network fees: please keep at least ${PHX_CUSTOMER_MIN_SOL} SOL in this wallet, then press start again. Nothing was paid or approved.`;
const ROW_AGENT_NAME = "mark-follow-phx";

export type PhxRow = {
  account: string; exchange: "phoenix" | "hyperliquid"; agent_address: string; agent_key_enc: string; status: FollowStatus;
  share_pct: number; max_daily_loss_pct: number; leverage?: number; leverage_ack_at?: string | null;
  entered: Record<string, number>; consent_at: string | null; consent_version: string | null; created_at: string;
  last_note: string | null; last_run_at: string | null; last_error?: string | null; last_error_at?: string | null;
  /** what the Phoenix port keeps between runs (lib/phx-follow.ts). {} = nothing. */
  phx_state?: unknown;
};
export type PhxPendingIn = Pick<PhxRow, "account" | "agent_address" | "agent_key_enc" | "share_pct" | "leverage" | "leverage_ack_at" | "consent_version" | "consent_at"> & { nonce: number };
export type PhxStore = {
  /** the row of this account, whatever its exchange (a Hyperliquid row is refused by the handlers) */
  get(account: string): Promise<PhxRow | null>;
  /**
   * Writes a PENDING Phoenix row (exchange phoenix, empty phx_state), first writer wins. `expect` null = insert only (false when any row exists).
   * `expect` set = replace only while the row is still Phoenix, pending / expired / revoked AND still holds exactly that Mark key (compare and set).
   */
  savePending(row: PhxPendingIn, nowIso: string, expect: { agent_address: string } | null): Promise<boolean>;
  /** pending -> patch, only while the row is still pending AND still holds this Mark key (compare and set; also how a fresh sign-up steps back). */
  activate(account: string, markKey: string, patch: Partial<PhxRow>): Promise<boolean>;
  update(account: string, patch: Partial<PhxRow>): Promise<void>;
  countOpen(sinceIso: string, exchange: "phoenix"): Promise<number>;
  /** Marks an action signature as used. false = it was used before (a replay). `untilMs`: it can be forgotten after that (it has expired anyway). */
  useSignature(signature: string, untilMs: number): Promise<boolean>;
  /** How many order ids of Mark's are stored for this account (mark_follow_oids). */
  markOrdersLeft(account: string): Promise<number>;
  /**
   * Durable onboarding budget (mark_config): one claim per wallet per UTC day, at most `perIp` per connection hash and `perDay` in total per UTC day.
   * Atomic per slot. ok = the slots are taken (give them back with releaseOnboarding when nothing was sent).
   */
  claimOnboarding(p: { account: string; ipHash: string; day: string; perIp: number; perDay: number }): Promise<{ ok: true; keys: string[] } | { ok: false; reason: "wallet" | "ip" | "global" }>;
  releaseOnboarding(keys: string[]): Promise<void>;
};

export type PhxDeps = {
  store: PhxStore;
  rpc: {
    /** the position authority of the customer's trader account; undefined = he has no Phoenix trader account. Throws when unreadable. */
    positionAuthorityOf(owner: string): Promise<string | undefined>;
    /**
     * A landed transaction's payment to `to`: who paid its fee (the sender), how many lamports `to` received in it, whether it failed, and when it
     * landed. null = not found (yet) at "confirmed". Throws when unreadable.
     */
    paidTo?(signature: string, to: string): Promise<{ from: string; lamports: number; failed: boolean; blockTimeMs: number | null } | null>;
    solBalance(addr: string): Promise<number>;
  };
  tx: PhxTxBuilder;
  /**
   * Read-only data for the dashboard (optional: without it the fields come back null). Never takes the loop's lease and never writes.
   * balanceUsd: what Mark can trade with, the customer's CROSS account (subaccount 0, lib/phxexec-io.ts phxBalanceUsd). calls: Mark's levels of the given call ids (mark_calls).
   */
  view?: { balanceUsd(owner: string): Promise<number>; calls(ids: number[]): Promise<PhxCallLevels[]>;
    /** USDC collateral in the customer's OTHER Phoenix subaccounts (isolated; Mark never touches them). Optional: without it the field is null. */
    otherSubaccountsUsd?(owner: string): Promise<number> };
  /** A Solana wallet signed in for the first time: remembers it and answers how many have so far (null = known already). Optional. */
  noteConnect?: (account: string) => Promise<number | null>;
  /** Mark's fee payer (PHX_FEE_PAYER_KEY): pays and partially signs the onboarding of a trader account (Phoenix co-signs). Throws when not configured. */
  feePayer: () => Promise<KeyPairSigner>;
  /** a fresh ed25519 key for Mark on this customer's account (base58 secret, never logged) */
  newMarkKey: () => { secretB58: string; address: string };
  encrypt: (plain: string, account: string) => string;
  /**
   * Runs `fn` with a Phoenix port for this customer under the trading loop's lease (so no trading pass runs at the same time) and with the
   * stored state (registry, pending stops); `entered` is the row's entered map read under the lease. Throws "busy..." when another run holds him.
   */
  withPort: <T>(account: string, fn: (port: PhxPort, entered: Record<string, number>) => Promise<T>) => Promise<T>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** wait between closing and re-reading inside flattenPhx (default 700 ms; tests 0) */
  settleMs?: number;
  notifyOwner?: (html: string) => Promise<void>;
  /** invite list (Solana addresses, exact case), read on every sign-up. undefined = open to everyone. When absent, cfg.allow is used. */
  allowList?: () => Promise<string[] | undefined>;
  /** one-way hash of a connection address (as the Hyperliquid sign-up hashes ip_hash) */
  hashIp?: (ip: string) => string;
  cfg: {
    open: boolean; network: Network; /** PHOENIX_MAX */ maxFollowers: number; leverages?: readonly number[]; allow?: string[]; inviteOnly?: boolean;
    /** PHX_ONBOARD_PER_IP_DAY (default 2) and PHX_ONBOARD_PER_DAY (default 20): new Phoenix accounts Mark's fee payer pays for per UTC day */
    onboardPerIpDay?: number; onboardPerDay?: number;
  };
};

const fail = (status: number, message: string): never => { throw new FollowError(status, message); };
const NOT_VALID = "this request is no longer valid, start again";

const acct = (a: unknown): string => normAccountFor("phoenix", typeof a === "string" ? a : "") ?? fail(400, "invalid Solana wallet address");

// ---------- sign-in ----------

export type PhxAuthOp = "session" | "start" | "pause" | "resume" | "settings" | "stop" | "withdraw";
export type PhxAuth = { ts: number; signature: string; op?: PhxAuthOp };

/** The text the wallet signs: the same shape as authMessage() (lib/follow-api.ts) plus the chain. The account keeps its exact case. */
export function phxAuthMessage(op: PhxAuthOp, account: string, ts: number, value = "", network: Network = "mainnet"): string {
  return ["Mark follow", "Site: markaitrader.com", "Chain: Solana", `Network: ${network}`, `Action: ${op}`, `Account: ${account}`, `Issued: ${ts}`, ...(value ? [`Value: ${value}`] : [])].join("\n");
}
/** What the start signature covers: the amount (base units), share, leverage, the risk confirmation and the terms with the US / sanctions point. */
export const phxStartValue = (amountBase: bigint, sharePct: number, leverage: number, riskAck: boolean): string =>
  `amount=${amountBase};share=${sharePct};lev=${leverage}${riskAck ? ";risk=ack" : ""};terms=${PHX_CONSENT_VERSION};notUS=yes`;

/** ed25519 over the UTF-8 text, against the base58 address (= the public key). Any problem = false. */
export async function verifySolMessage(account: string, message: string, signatureB58: string): Promise<boolean> {
  try {
    const sig = new Uint8Array(getBase58Encoder().encode(signatureB58));
    if (sig.length !== 64) return false;
    const key = await getPublicKeyFromAddress(address(account));
    return await verifySignature(key, sig as SignatureBytes, new TextEncoder().encode(message));
  } catch { return false; }
}

/** Checks a wallet signature for `allowed` ops. An action signature (not "session") is good for 5 minutes and only ONCE. */
export async function phxAuth(d: PhxDeps, account: string, auth: unknown, allowed: PhxAuthOp[], value = ""): Promise<void> {
  const a = auth as Partial<PhxAuth> | undefined;
  if (!a || typeof a.ts !== "number" || !Number.isFinite(a.ts) || typeof a.signature !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(a.signature)) return fail(401, "signature required");
  const op = (a.op ?? "session") as PhxAuthOp;
  if (!allowed.includes(op)) return fail(401, "this signature cannot be used for this action");
  const age = d.now() - a.ts, window = op === "session" ? SESSION_MS : ACTION_MS;
  if (age > window || age < -60_000) return fail(401, "signature expired, please sign again");
  if (!(await verifySolMessage(account, phxAuthMessage(op, account, a.ts, op === "session" ? "" : value, d.cfg.network), a.signature))) return fail(401, "signature does not match this wallet");
  if (op !== "session" && !(await d.store.useSignature(a.signature, a.ts + window + 60_000))) return fail(401, "this signature was already used, please sign again");
}

// ---------- terms ----------

/** The points the customer ticks on the page (EN; the page translates). Each one must come back true. */
export const PHX_CONSENT_POINTS = [
  { key: "feePerFill", text: "Mark's fee is 0.05 % of every fill of his orders on your account (through Phoenix Flight)." },
  { key: "noOnchainFeeCap", text: "Phoenix has no on-chain fee ceiling per customer. Mark's code refuses any fee above 0.1 %." },
  { key: "notUsOrSanctioned", text: "I am not a US person and not a sanctioned person, and I do not act for one." },
  { key: "freshAccount", text: "A separate, fresh Phoenix account (wallet) only for Mark is recommended." },
  { key: "ownPositionsSkipped", text: "Mark never opens a trade in a coin where I hold my own position on this account." },
] as const;

function checkConsent(c: unknown): void {
  const o = (c && typeof c === "object" ? c : {}) as Record<string, unknown>;
  if (o.version !== PHX_CONSENT_VERSION) return fail(400, "please accept the current terms");
  if (o.notUsOrSanctioned !== true) return fail(403, "Following Mark on Phoenix is not available to US persons or sanctioned persons. Please confirm that you are neither.");
  if (!PHX_CONSENT_POINTS.every((p) => o[p.key] === true)) return fail(400, "please confirm every point of the terms");
}

export function publicPhxConfig(d: PhxDeps) {
  return {
    exchange: "phoenix" as const, open: d.cfg.open, network: d.cfg.network, consentVersion: PHX_CONSENT_VERSION, consentPoints: PHX_CONSENT_POINTS,
    tradeFeePct: PHX_FEE_BPS / 100, tradeFeeMaxPct: PHX_MAX_FEE_BPS / 100, minDepositUsdc: PHX_MIN_DEPOSIT_USDC, usdcDecimals: USDC_DECIMALS,
    minUsedUsdcByLeverage: Object.fromEntries(FOLLOW_LEVERAGES.map((l) => [l, phxMinUsedUsdc(l)])),
    bounds: BOUNDS, leverages: enabledLeverages(d), defaultLeverage: FOLLOW_DEFAULT_LEVERAGE, minLossByLeverage: MIN_DAILY_LOSS_BY_LEVERAGE,
    inviteOnly: !!d.cfg.inviteOnly,
  };
}

// ---------- helpers ----------

const RISK_WORDS = "please confirm that you understand the risk of a higher leverage";
const enabledLeverages = (d: Pick<PhxDeps, "cfg">): readonly number[] => (d.cfg.leverages && d.cfg.leverages.length ? d.cfg.leverages.filter((n) => (FOLLOW_LEVERAGES as readonly number[]).includes(n)) : [FOLLOW_DEFAULT_LEVERAGE]);
function pickLeverage(raw: unknown, current: number, enabled: readonly number[]): number | string {
  if (raw === undefined || raw === null || raw === "") return current;
  const n = Number(raw);
  return Number.isInteger(n) && (n === current || enabled.includes(n)) && (FOLLOW_LEVERAGES as readonly number[]).includes(n) ? n : `leverage must be one of ${enabled.join(", ")}`;
}
async function ownerNote(d: PhxDeps, html: string): Promise<void> {
  if (!d.notifyOwner) return;
  try { await d.notifyOwner(html); } catch { /* the customer's step goes on */ }
}
/** Invite list: exact, case-sensitive comparison (base58). A list that cannot be read lets nobody in. */
async function isInvited(d: PhxDeps, account: string): Promise<boolean> {
  const allow = d.allowList ? await d.allowList().catch(() => [] as string[]) : d.cfg.allow;
  return !allow || allow.includes(account);
}
async function phxRow(d: PhxDeps, account: string): Promise<PhxRow | null> {
  const r = await d.store.get(account);
  return r && r.exchange === "phoenix" ? r : null;
}
/** true when the customer's existing trader account can take deposits. Unreadable, or gone between the two reads: 503, nothing changed. */
async function activatedOf(d: PhxDeps, account: string): Promise<boolean> {
  const a = await d.tx.activated(account).catch(() => null);
  if (a === null || a === undefined) return fail(503, "Could not read your Phoenix account right now, nothing was changed. Please try again.");
  return a;
}
async function authorityOf(d: PhxDeps, account: string): Promise<string | undefined> {
  try { return await d.rpc.positionAuthorityOf(account); }
  catch { return fail(503, "Could not read your Phoenix account right now, nothing was changed. Please try again."); }
}
const sinceFresh = (d: PhxDeps) => new Date(d.now() - PENDING_TTL_MS).toISOString();

// ---------- start ----------

export const PHX_ONBOARD_PER_IP_DAY = 2;
export const PHX_ONBOARD_PER_DAY = 20;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const hasState = (s: unknown): boolean => !!s && typeof s === "object" && Object.keys(s as object).length > 0;
const STOP_LEFTOVER_TEXT = "Your stop is not finished: Mark still keeps a record for this Phoenix account, and something of his may still be on it (a position or an order). Press Finish stop: Mark checks again and closes what is his. Anything Mark can no longer change you close yourself in Phoenix.";
const STOP_NOT_FINISHED = "Your earlier stop is not finished: Mark still keeps a record for this Phoenix account. Please press Stop again first, then you can follow again.";

/**
 * Pure slot logic of the onboarding budget over an atomic "insert if absent" (a unique key). Used by both stores, so they agree exactly.
 * Order: the wallet's claim of the day, one of the `perIp` slots of the connection, one of the `perDay` global slots. A refusal gives back what it took.
 */
export async function claimOnboardingWith(ins: (key: string) => Promise<boolean>, del: (key: string) => Promise<void>, p: { account: string; ipHash: string; day: string; perIp: number; perDay: number }): Promise<{ ok: true; keys: string[] } | { ok: false; reason: "wallet" | "ip" | "global" }> {
  const taken: string[] = [];
  const back = async () => { for (const k of taken) await del(k).catch(() => undefined); };
  const w = `phx_ob_${p.day}_w_${p.account}`;
  if (!(await ins(w))) return { ok: false, reason: "wallet" };
  taken.push(w);
  let got = false;
  for (let n = 1; n <= p.perIp && !got; n++) { const k = `phx_ob_${p.day}_ip_${p.ipHash}_${n}`; if (await ins(k)) { taken.push(k); got = true; } }
  if (!got) { await back(); return { ok: false, reason: "ip" }; }
  got = false;
  for (let n = 1; n <= p.perDay && !got; n++) { const k = `phx_ob_${p.day}_g_${n}`; if (await ins(k)) { taken.push(k); got = true; } }
  if (!got) { await back(); return { ok: false, reason: "global" }; }
  return { ok: true, keys: taken };
}

/**
 * Sign-up. Returns the customer's unsigned transactions: deposit (if an amount is given) + DelegateTrader(new = Mark's key) in ONE transaction
 * when it fits into 1232 bytes, otherwise two in the order [deposit, delegate].
 *  - A pending sign-up keeps ITS Mark key (a retry never replaces a key that may already be delegated on chain); a delegate that already landed
 *    is not asked for again ("already approved, press confirm").
 *  - The pending row is written (first writer wins) BEFORE a Phoenix trader account is onboarded (Phoenix's public API, paid by Mark's fee payer,
 *    within the durable daily budget), so the slot is visible and counted. Onboarded = no trader account yet, OR one without the
 *    DepositCollateral capability (a plain RegisterTrader account cannot take the deposit: it is activated the same way).
 */
export async function phxStart(d: PhxDeps, body: { account?: unknown; auth?: unknown; amountUsdc?: unknown; sharePct?: unknown; leverage?: unknown; riskAck?: unknown; consent?: unknown }, meta: { ip?: string } = {}) {
  if (!d.cfg.open) return fail(503, "Following on Phoenix is not open yet");
  const account = acct(body.account);
  // inputs first (they are part of the signed text)
  const amount = body.amountUsdc === undefined || body.amountUsdc === null || body.amountUsdc === "" ? 0n : usdcBaseUnits(body.amountUsdc);
  if (amount === undefined) return fail(400, `The amount must be a number of USDC (at most ${USDC_DECIMALS} decimals).`);
  const min = BigInt(PHX_MIN_DEPOSIT_USDC) * 10n ** BigInt(USDC_DECIMALS);
  if (amount > 0n && amount < min) return fail(400, `Please deposit at least ${PHX_MIN_DEPOSIT_USDC} USDC: with less, Mark's trades would be too small for Phoenix and he would skip them.`);
  const sp = body.sharePct === undefined || body.sharePct === null ? 100 : Number(body.sharePct);
  if (!Number.isInteger(sp) || sp < BOUNDS.sharePct[0] || sp > BOUNDS.sharePct[1]) return fail(400, `share must be a whole number from ${BOUNDS.sharePct[0]} to ${BOUNDS.sharePct[1]}`);
  const lv = pickLeverage(body.leverage, FOLLOW_DEFAULT_LEVERAGE, enabledLeverages(d));
  if (typeof lv === "string") return fail(400, lv);
  const risk = body.riskAck === true;
  if (lv > FOLLOW_DEFAULT_LEVERAGE && !risk) return fail(400, RISK_WORDS);
  { const low = dailyLossTooLow(lv, 20); if (low) return fail(400, low); }

  await phxAuth(d, account, body.auth, ["start"], phxStartValue(amount, sp, lv, risk));
  checkConsent(body.consent);
  if (!(await isInvited(d, account))) return fail(403, "Following is in a private test right now. It opens to everyone soon: join Mark's channel to hear first.");

  const now = d.now(), nowIso = new Date(now).toISOString();
  let row = await d.store.get(account);
  const refuseRow = (r: PhxRow | null) => {
    if (r && r.exchange !== "phoenix") return fail(409, "This wallet is already signed up for another exchange.");
    if (r && (r.status === "active" || r.status === "paused")) return fail(409, "Mark already trades for this wallet");
    // a stop that ended while something of Mark's may still be there keeps his key and record: never start over them
    if (r && r.status === "revoked" && (!!r.agent_key_enc || hasState(r.phx_state))) return fail(409, STOP_NOT_FINISHED);
  };
  refuseRow(row);
  if ((await d.store.markOrdersLeft(account)) > 0) return fail(409, "Mark still has orders on this Phoenix account from an earlier follow. Please check your open orders in Phoenix, or contact us.");
  const pa = await authorityOf(d, account);
  // an existing account must be able to take deposits (DepositCollateral); one that cannot is activated through the same onboarding
  const needsOnboard = pa === undefined || !(await activatedOf(d, account));
  // a pending sign-up whose key is (or may soon be) the authority on chain keeps that key
  const reusable = (r: PhxRow | null): r is PhxRow => !!r && r.status === "pending" && !!r.agent_key_enc && (pa === r.agent_address || now - Date.parse(r.created_at) < PENDING_TTL_MS);
  if (!reusable(row) && (await d.store.countOpen(sinceFresh(d), "phoenix")) >= d.cfg.maxFollowers) return fail(503, FULL_GROUP_TEXT);
  if (amount > 0n) {
    const held = await d.tx.walletUsdc(account).catch(() => null);
    if (held === null) return fail(503, "Could not read your wallet right now, nothing was changed. Please try again.");
    if (held < amount) return fail(400, `Your wallet holds ${usdcText(held)} USDC, less than the ${usdcText(amount)} USDC you want to deposit.`);
  }
  const onAccount = async (): Promise<number> => {
    const eq = pa === undefined ? 0 : await d.tx.equityUsd(account).catch(() => null);
    if (eq === null) return fail(503, "Could not read your Phoenix account right now, nothing was changed. Please try again.");
    return eq;
  };
  if (amount === 0n && !(reusable(row) && pa === row.agent_address)) {
    const eq = await onAccount();
    if (!(eq >= PHX_MIN_DEPOSIT_USDC)) return fail(400, `Please deposit at least ${PHX_MIN_DEPOSIT_USDC} USDC.`);
    const small = phxTooSmall(eq, sp, lv);
    if (small) return fail(400, small);
  }
  // settings that could never lead to a trade are refused before anything is saved or paid (owner 01.12.2026). The deposit alone is checked
  // first; only when it is not enough is the money already on the account read and added.
  const adding = Number(amount) / 10 ** USDC_DECIMALS;
  if (amount > 0n && phxTooSmall(adding, sp, lv)) {
    const small = phxTooSmall((await onAccount()) + adding, sp, lv);
    if (small) return fail(400, small);
  }
  // the customer signs and pays his own transactions (and a new account is paid by Mark): without a little SOL nothing is spent on him (I9)
  if (needsOnboard || amount > 0n || !(reusable(row) && pa === row.agent_address)) {
    const sol = await d.rpc.solBalance(account).catch(() => null);
    if (sol === null || !Number.isFinite(sol)) return fail(503, "Could not read your wallet right now, nothing was changed. Please try again.");
    if (needsOnboard && !(sol >= PHX_ONBOARD_CUSTOMER_SOL)) return fail(400, NEED_SOL_ACCOUNT_TEXT);
    if (!(sol >= PHX_CUSTOMER_MIN_SOL)) return fail(400, NEED_SOL_TEXT);
  }

  // Mark's key: the pending one, or a new one. First writer wins; a loser re-reads and takes the winner's key.
  let key: { address: string; enc: string } | undefined, fresh = false;
  for (let i = 0; i < 2 && !key; i++) {
    const reuse = reusable(row);
    const k = reuse ? { address: row!.agent_address, enc: row!.agent_key_enc } : (() => { const n = d.newMarkKey(); if (n.address === account) return fail(500, "something went wrong, please try again"); return { address: n.address, enc: d.encrypt(n.secretB58, account) }; })();
    const ok = await d.store.savePending({ account, agent_address: k.address, agent_key_enc: k.enc, share_pct: sp, leverage: lv, leverage_ack_at: lv > FOLLOW_DEFAULT_LEVERAGE ? nowIso : null, consent_version: PHX_CONSENT_VERSION, consent_at: nowIso, nonce: now }, nowIso, row ? { agent_address: row.agent_address } : null);
    if (ok) { key = k; fresh = !reuse; break; }
    row = await d.store.get(account);
    refuseRow(row);
  }
  if (!key) return fail(409, "Another sign-up for this wallet is running. Please wait a moment and try again.");
  /** a key this call made and never handed out: on a refusal before anything was sent, the row steps back (no partial state) */
  // compare and set: only while the row is still pending AND still holds exactly this call's key (a later sign-up's key is never wiped)
  const undo = async () => { if (fresh) await d.store.activate(account, key!.address, { status: "revoked", agent_key_enc: "" }).catch(() => undefined); };
  if (fresh && (await d.store.countOpen(sinceFresh(d), "phoenix")) > d.cfg.maxFollowers) {          // two guests at the same moment: the later one steps back
    await undo();
    return fail(503, FULL_GROUP_TEXT);
  }
  if (needsOnboard) return askOpeningPayment(d, account, key, amount, meta, { fresh, undo, note: `${usdcText(amount)} USDC, ${lv}x, ${sp} %` });
  return customerSteps(d, account, key, amount, pa, { fresh, undo, onboarded: false, note: `${usdcText(amount)} USDC, ${lv}x, ${sp} %` });
}

/** Deposit (when an amount is given) and Mark's permission (unless it is already there), packed for the customer's wallet. */
async function customerSteps(d: PhxDeps, account: string, key: { address: string }, amount: bigint, pa: string | undefined, o: { fresh: boolean; undo: () => Promise<void>; onboarded: boolean; note: string }) {
  const approved = pa !== undefined && pa === key.address;
  const [bh, dep, del] = await Promise.all([d.tx.latestBlockhash(), amount > 0n ? d.tx.depositIxs(account, amount) : Promise.resolve(null), approved ? Promise.resolve(null) : d.tx.delegateIxs(account, key.address)]);
  const steps = [...(dep ? [{ kind: "deposit", ixs: dep }] : []), ...(del ? [{ kind: "delegate", ixs: del }] : [])];
  const base = { exchange: "phoenix" as const, markKey: key.address, amount: amount.toString(), amountUsdc: usdcText(amount), onboarded: o.onboarded, alreadyApproved: approved, network: d.cfg.network };
  if (!steps.length) return { ...base, txs: [] as string[], kinds: [] as string[], bytes: [] as number[], validUntilBlockHeight: bh.lastValidBlockHeight.toString(), text: "Mark's permission is already on Phoenix. Press confirm." };
  let packed;
  try { packed = packCustomerTxs(account, steps, bh); }
  catch (e) { console.error("phoenix start: transactions not built:", (e as Error).message); await o.undo(); return fail(500, "Could not build your transactions right now, nothing was saved. Please try again."); }
  if (o.fresh || o.onboarded) await ownerNote(d, `🔵 <b>Phoenix-Gast ${shortAccount(account)}</b> unterschreibt Einzahlung + Freigabe (${o.note})${o.onboarded ? ", sein Phoenix-Konto ist eben eröffnet (er hat die Eröffnung selbst bezahlt)" : ""}.`);
  return { ...base, txs: packed.txs, kinds: packed.kinds, bytes: packed.bytes, validUntilBlockHeight: bh.lastValidBlockHeight.toString(), ...(approved ? { text: "Mark's permission is already on Phoenix. Sign the deposit, then press confirm." } : {}) };
}

// ---------- the opening of a new Phoenix account, paid by the customer ----------

/** System Program transfer (instruction 2): `lamports` from `from` (signs) to `to`. */
function transferIx(from: string, to: string, lamports: number) {
  const data = new Uint8Array(12); const v = new DataView(data.buffer);
  v.setUint32(0, 2, true); v.setBigUint64(4, BigInt(lamports), true);
  return { programAddress: address("11111111111111111111111111111111"), accounts: [{ address: address(from), role: AccountRole.WRITABLE_SIGNER }, { address: address(to), role: AccountRole.WRITABLE }], data };
}

/**
 * Start for a wallet without a deposit-ready Phoenix account: takes the day's opening slot (one per wallet, the per-connection and global limits)
 * and hands the customer the payment for his opening (PHX_OPENING_LAMPORTS to Mark's fee payer, his only transaction now). Refuses BEFORE any
 * payment when Mark could not open the account afterwards (no fee payer, the network does not answer, the fee payer too low even with it).
 */
async function askOpeningPayment(d: PhxDeps, account: string, key: { address: string }, amount: bigint, meta: { ip?: string }, o: { fresh: boolean; undo: () => Promise<void>; note: string }) {
  const refuse = async (why: string, status = 503, keys: string[] = []) => {
    if (keys.length) await d.store.releaseOnboarding(keys).catch(() => undefined);
    await o.undo();
    return fail(status, `Mark cannot open your Phoenix account right now (${why}). Nothing was paid or approved. Please try again later.`);
  };
  let ipHash = "unknown";
  try { if (meta.ip && d.hashIp) ipHash = d.hashIp(meta.ip) || "unknown"; } catch { /* the shared bucket */ }
  const claim = await d.store.claimOnboarding({ account, ipHash, day: utcDay(d.now()), perIp: d.cfg.onboardPerIpDay ?? PHX_ONBOARD_PER_IP_DAY, perDay: d.cfg.onboardPerDay ?? PHX_ONBOARD_PER_DAY }).catch((e) => { console.error("phoenix onboarding budget unreadable:", String((e as Error)?.message ?? e).slice(0, 120)); return null; });
  if (!claim) return refuse("the daily limit could not be checked");
  // the wallet already holds today's slot (an earlier start, paid or not, owner's phone test): ask for the payment again, take no new slots.
  // Nothing is lost by it: the customer pays every opening himself, and a payment only ever opens the account of the wallet that sent it.
  if (!claim.ok && claim.reason !== "wallet") {
    if (claim.reason === "global") await ownerNote(d, `🚧 <b>Phoenix</b>: Tageslimit für neue Konten erreicht (PHX_ONBOARD_PER_DAY). Anmeldung von ${shortAccount(account)} abgelehnt, nichts bezahlt.`);
    return refuse("today's limit of new Phoenix accounts is reached", 429);
  }
  const keys = claim.ok ? claim.keys : [];
  // first choice: the customer's wallet pays the opening itself (Mark's fee payer spends nothing)
  let opening: { tx: string; validUntilBlockHeight: bigint } | null = null;
  if (d.tx.customerOnboarding && account !== (await d.feePayer().then((p) => p.address as string, () => ""))) {
    try { opening = await d.tx.customerOnboarding.build(account); openings.set(account, { tx: opening.tx, until: d.now() + OPENING_TTL_MS }); }
    catch (e) { console.warn("phoenix start: customer-paid opening not built:", String((e as Error)?.message ?? e).slice(0, 160)); }
  }
  // fallback: the payment to Mark's fee payer, who then opens the account (only while he could)
  const payment = await openingPayment(d, account);
  if (!opening && !payment.ok) {
    if (payment.note) await ownerNote(d, payment.note);
    return refuse(payment.why, payment.status, keys);
  }
  if (o.fresh) await ownerNote(d, `🔵 <b>Phoenix-Gast ${shortAccount(account)}</b> meldet sich an (${o.note}) und ${opening ? "bezahlt die Eröffnung seines Phoenix-Kontos selbst (seine Wallet ist Fee Payer)" : `zahlt ${PHX_OPENING_LAMPORTS / 1e9} SOL für die Eröffnung seines Phoenix-Kontos`}.`);
  return { exchange: "phoenix" as const, markKey: key.address, amount: amount.toString(), amountUsdc: usdcText(amount), onboarded: false, alreadyApproved: false, network: d.cfg.network,
    ...(opening ? { opening: { tx: opening.tx } } : {}),
    ...(payment.ok ? { pay: payment.pay } : {}),
    txs: [] as string[], kinds: [] as string[], bytes: [] as number[], validUntilBlockHeight: (opening?.validUntilBlockHeight ?? (payment.ok ? payment.until : 0n)).toString() };
}

/** Built openings handed to a wallet, per customer: the signed copy must be exactly this (phxOpenSigned). Short-lived (a blockhash lives ~1 min). */
const openings = new Map<string, { tx: string; until: number }>();
const OPENING_TTL_MS = 3 * 60_000;

/** The payment for an opening by Mark's fee payer (the fallback), or why it cannot be offered. */
async function openingPayment(d: PhxDeps, account: string): Promise<{ ok: true; pay: { tx: string; lamports: number; to: string }; until: bigint } | { ok: false; why: string; status: number; note?: string }> {
  let payer: KeyPairSigner;
  try { payer = await d.feePayer(); } catch { return { ok: false, why: "not set up", status: 503 }; }
  const sol = await d.rpc.solBalance(payer.address).catch(() => null);
  if (sol === null) return { ok: false, why: "the network did not answer", status: 503 };
  if (!(sol + PHX_OPENING_LAMPORTS / 1e9 >= Math.max(PHX_ONBOARD_MIN_SOL, PHX_MIN_FEE_PAYER_SOL))) {
    return { ok: false, why: "Mark's network fee wallet is low", status: 503, note: `⛽ <b>Phoenix Fee Payer</b>: zu wenig SOL, selbst mit der Zahlung des Kunden (${sol} SOL). Anmeldung von ${shortAccount(account)} abgelehnt, nichts bezahlt.` };
  }
  if (account === payer.address) return { ok: false, why: "this wallet cannot be used", status: 400 };
  const bh = await d.tx.latestBlockhash();
  try {
    const packed = packCustomerTxs(account, [{ kind: "opening", ixs: [transferIx(account, payer.address, PHX_OPENING_LAMPORTS) as never] }], bh);
    return { ok: true, pay: { tx: packed.txs[0]!, lamports: PHX_OPENING_LAMPORTS, to: payer.address }, until: bh.lastValidBlockHeight };
  } catch (e) { console.error("phoenix start: payment not built:", (e as Error).message); return { ok: false, why: "the payment could not be prepared", status: 500 }; }
}

/**
 * Second step of a start with the customer-paid opening: the page sends the opening its wallet signed. It must be exactly the one start built
 * for this wallet (PhxWalletChangedTx otherwise, status 422: the page then uses the payment). Phoenix co-signs and sends it; then the answer
 * carries the deposit and permission transactions, like start.
 */
export async function phxOpenSigned(d: PhxDeps, body: { account?: unknown; auth?: unknown; signed?: unknown; amountUsdc?: unknown }) {
  const pre = await openingPre(d, body);
  const { account, amount, row, note } = pre;
  if (typeof body.signed !== "string" || body.signed.length > 4000) return fail(400, NOT_VALID);
  let pa = await authorityOf(d, account);
  let onboarded = false;
  if (pa === undefined || !(await activatedOf(d, account))) {
    const built = openings.get(account);
    if (!built || d.now() > built.until || !d.tx.customerOnboarding) return fail(409, "The opening of your Phoenix account expired before it was signed. Nothing was paid. Please press start again.");
    try { await d.tx.customerOnboarding.send(account, built.tx, body.signed); }
    catch (e) {
      const m = String((e as Error)?.message ?? e);
      console.error("phoenix customer-paid opening failed:", m.slice(0, 200));
      if (e instanceof PhxWalletChangedTx) return fail(422, "Your wallet changed the opening transaction, so Phoenix would refuse it. Nothing was paid.");
      if (e instanceof PhxOnboardRefused) return fail(400, "The opening of your Phoenix account was refused before it was sent. Nothing was paid. Please press start again.");
      return fail(503, "The opening of your Phoenix account may not have gone through. Please wait a moment and press start again: an account that exists is never opened twice.");
    }
    openings.delete(account);
    const now = await d.tx.activated(account).catch(() => undefined);
    if (now !== true) return fail(503, "Your Phoenix account was created. Please press start again in a moment.");
    onboarded = true;
    await ownerNote(d, `💸 <b>${shortAccount(account)}</b> hat sein Phoenix-Konto selbst eröffnet und bezahlt (seine Wallet war Fee Payer).`);
    pa = await authorityOf(d, account);
  }
  return customerSteps(d, account, { address: row.agent_address }, amount, pa, { fresh: false, undo: async () => undefined, onboarded, note });
}

/** What both second steps check first: open, the amount, the session, the invite, a pending row of this sign-up. */
async function openingPre(d: PhxDeps, body: { account?: unknown; auth?: unknown; amountUsdc?: unknown }) {
  if (!d.cfg.open) return fail(503, "Following on Phoenix is not open yet");
  const account = acct(body.account);
  const amount = body.amountUsdc === undefined || body.amountUsdc === null || body.amountUsdc === "" ? 0n : usdcBaseUnits(body.amountUsdc);
  if (amount === undefined) return fail(400, `The amount must be a number of USDC (at most ${USDC_DECIMALS} decimals).`);
  const min = BigInt(PHX_MIN_DEPOSIT_USDC) * 10n ** BigInt(USDC_DECIMALS);
  if (amount > 0n && amount < min) return fail(400, `Please deposit at least ${PHX_MIN_DEPOSIT_USDC} USDC: with less, Mark's trades would be too small for Phoenix and he would skip them.`);
  await phxAuth(d, account, body.auth, ["session"]);
  if (!(await isInvited(d, account))) return fail(403, "Following is in a private test right now. It opens to everyone soon: join Mark's channel to hear first.");
  const row = await phxRow(d, account);
  if (!row || row.status !== "pending" || !row.agent_key_enc) return fail(400, NOT_VALID);
  if (d.now() - Date.parse(row.created_at) >= PENDING_TTL_MS) return fail(400, NOT_VALID);
  return { account, amount, row, note: `${usdcText(amount)} USDC, ${leverageOf(row)}x, ${row.share_pct} %` };
}

/**
 * Second step of a start for a wallet without a deposit-ready Phoenix account: the page sends the signature of the customer's payment. The
 * payment must have landed (confirmed, not failed), come from THIS wallet (it paid the fee) and brought Mark's fee payer at least
 * PHX_OPENING_LAMPORTS, within the last PHX_PAYMENT_MAX_AGE_MS. A payment can only ever open the account of the wallet that sent it, and an
 * account that takes deposits already is never opened again. Then Mark's fee payer opens the account (Phoenix co-signs and sends) and the answer
 * carries the deposit and permission transactions, like start.
 */
export async function phxOpening(d: PhxDeps, body: { account?: unknown; auth?: unknown; paid?: unknown; amountUsdc?: unknown }) {
  const sig = typeof body.paid === "string" ? body.paid : "";
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(sig)) { acct(body.account); return fail(400, NOT_VALID); }
  const { account, amount, row, note } = await openingPre(d, body);
  let pa = await authorityOf(d, account);
  let onboarded = false;
  if (pa === undefined || !(await activatedOf(d, account))) {
    let payer: KeyPairSigner;
    try { payer = await d.feePayer(); } catch { return fail(503, "Mark cannot open your Phoenix account right now. If you paid, it is not lost: we were told and will help."); }
    if (!d.rpc.paidTo) return fail(503, "Mark cannot check payments right now. If you paid, it is not lost: please press start again in a minute.");
    const p = await d.rpc.paidTo(sig, payer.address).catch(() => undefined);
    if (p === undefined) return fail(503, "Could not read your payment right now. If you paid, it is not lost: please wait a moment and press start again.");
    if (p === null) return fail(409, "Your payment for the account opening is not confirmed yet. Wait a few seconds; it is not lost.");
    if (p.failed) return fail(400, "Your payment for the account opening did not go through on Solana, so nothing was paid. Please press start again.");
    if (p.from !== account || p.lamports < PHX_OPENING_LAMPORTS) return fail(400, "This is not the payment for the opening of this wallet's Phoenix account. Nothing was opened.");
    if (p.blockTimeMs !== null && d.now() - p.blockTimeMs > PHX_PAYMENT_MAX_AGE_MS) return fail(400, "This payment is too old to open an account. Please press start again.");
    await openPaid(d, account, payer, sig);
    onboarded = true;
    const left = await d.rpc.solBalance(payer.address).catch(() => null);
    await ownerNote(d, `💸 <b>${shortAccount(account)}</b> hat ${p.lamports / 1e9} SOL für die Kontoeröffnung bezahlt, das Phoenix-Konto ist eröffnet.${left !== null ? `\nFee Payer jetzt: ${left.toFixed(4)} SOL` : ""}`);
    pa = await authorityOf(d, account);
  }
  return customerSteps(d, account, { address: row.agent_address }, amount, pa, { fresh: false, undo: async () => undefined, onboarded, note });
}

/** Mark's fee payer opens (or activates) the account the customer paid for. Every failure now tells the owner: the customer paid. */
async function openPaid(d: PhxDeps, account: string, payer: KeyPairSigner, sig: string): Promise<void> {
  const paidNote = (what: string) => ownerNote(d, `🚧 <b>Phoenix</b>: ${shortAccount(account)} hat ${PHX_OPENING_LAMPORTS / 1e9} SOL für die Eröffnung bezahlt (${sig.slice(0, 10)}…), aber ${what}. Bitte prüfen und eröffnen oder erstatten.`);
  const sol = await d.rpc.solBalance(payer.address).catch(() => null);
  if (sol === null || !(sol >= Math.max(PHX_ONBOARD_MIN_SOL, PHX_MIN_FEE_PAYER_SOL))) {
    await paidNote(`der Fee Payer hat zu wenig SOL (${sol ?? "?"})`);
    return fail(503, "Your payment arrived, but Mark cannot open your account right now. It is not lost: we were told and will open it or refund you.");
  }
  try { await d.tx.onboard({ owner: account, payer }); }
  catch (e) {
    console.error("phoenix onboarding failed:", String((e as Error)?.message ?? e).slice(0, 200));
    await paidNote(e instanceof PhxOnboardRefused ? "Phoenix hat die Eröffnung vor dem Senden abgelehnt" : "die Eröffnung ging nicht durch (evtl. gesendet)");
    return fail(503, "Your payment arrived, but the opening of your Phoenix account did not go through. It is not lost: we were told and will open it or refund you.");
  }
  const now = await d.tx.activated(account).catch(() => undefined);
  if (now === false) {
    await paidNote("Einzahlen ist danach weiterhin nicht freigeschaltet");
    return fail(503, "Your Phoenix account exists but is not ready for deposits yet. We were told and will help.");
  }
  if (now !== true) return fail(503, "Your Phoenix account was created. Please press start again in a moment.");
}

// ---------- confirm ----------

/** pending -> active, only once the chain shows Mark's key as the position authority of the customer's trader account. */
export async function phxConfirm(d: PhxDeps, body: { account?: unknown; auth?: unknown }) {
  if (!d.cfg.open) return fail(503, "Following on Phoenix is not open yet");
  const account = acct(body.account);
  await phxAuth(d, account, body.auth, ["session"]);
  const row = await phxRow(d, account);
  if (!row || row.status !== "pending" || !row.agent_key_enc) return fail(400, NOT_VALID);
  if (d.now() - Date.parse(row.created_at) >= PENDING_TTL_MS) return fail(400, NOT_VALID);
  let pa: string | undefined;
  for (let i = 0; i < 4; i++) {
    if (i) await d.sleep(1000);
    pa = await d.rpc.positionAuthorityOf(account).catch(() => undefined);
    if (pa === row.agent_address) break;
  }
  if (pa !== row.agent_address) return fail(409, "Phoenix does not show Mark's permission yet. If you signed, wait a few seconds and press confirm again. Nothing was changed.");
  const ok = await d.store.activate(account, row.agent_address, { status: "active", consent_version: PHX_CONSENT_VERSION, consent_at: new Date(d.now()).toISOString() });
  if (!ok) return fail(400, NOT_VALID);
  await ownerNote(d, `🟢 <b>Phoenix-Gast ${shortAccount(account)}</b> folgt Mark jetzt (${leverageOf(row)}x, ${row.share_pct} %).`);
  return { ok: true as const, exchange: "phoenix" as const, status: "active" as const, markKey: row.agent_address };
}

// ---------- status, pause, resume, settings ----------

export type PhxCallLevels = { id: number; symbol: string; side: "LONG" | "SHORT"; entry: number; stop: number; tp3: number | null; hit_idx: number; opened_at?: string; status: string };
export type PhxOpenTrade = { callId: number; coin: string; side: "long" | "short"; size: number; entry: number; stop: number | null; takeProfit: number | null };
/**
 * Mark's open trades on this account: every OPEN call in `entered` with a size above 0 (the size of the position Mark opened, lib/mirror.ts), with Mark's
 * levels of that call. The stop is the one Mark moved to after the first milestone when it was reached; the take profit is his one target (tp3).
 */
export function phxOpenTrades(entered: Record<string, number> | null | undefined, calls: PhxCallLevels[]): PhxOpenTrade[] {
  const byId = new Map(calls.map((c) => [Number(c.id), c]));
  const out: PhxOpenTrade[] = [];
  for (const [k, v] of Object.entries(entered ?? {})) {
    const size = Number(v), c = byId.get(Number(k));
    if (!(size > 0) || !c || c.status !== "open") continue;          // only calls that are still open (a closed call's size can linger in `entered`)
    const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
    const stop = c.hit_idx >= 1 ? stopAfterTp1({ entry: c.entry, side: c.side, opened_at: c.opened_at }) : c.stop;
    out.push({ callId: Number(k), coin: String(c.symbol), side: c.side === "LONG" ? "long" : "short", size, entry: c.entry, stop: num(stop), takeProfit: num(c.tp3) });
  }
  return out;
}
/** The read-only part of status. One failing read never fails the status: that field is null and named in `unavailable`. */
async function phxView(d: PhxDeps, account: string, row: PhxRow): Promise<{ accountValueUsd: number | null; otherSubaccountsUsd: number | null; trades: PhxOpenTrade[] | null; unavailable: string[] }> {
  const unavailable: string[] = [];
  const ids = Object.entries(row.entered ?? {}).filter(([, v]) => Number(v) > 0).map(([k]) => Number(k)).filter(Number.isInteger);
  const [bal, other, trades] = await Promise.all([
    d.view ? d.view.balanceUsd(account).then((x) => (Number.isFinite(x) ? x : null), () => null) : Promise.resolve(null),
    d.view?.otherSubaccountsUsd ? d.view.otherSubaccountsUsd(account).then((x) => (Number.isFinite(x) && x >= 0 ? x : null), () => null) : Promise.resolve(null),
    !ids.length ? Promise.resolve([] as PhxOpenTrade[]) : d.view ? d.view.calls(ids).then((c) => phxOpenTrades(row.entered, c), () => null) : Promise.resolve(null),
  ]);
  if (bal === null) unavailable.push("accountValueUsd");
  if (trades === null) unavailable.push("trades");
  return { accountValueUsd: bal, otherSubaccountsUsd: other, trades, unavailable };
}

export async function phxStatus(d: PhxDeps, body: { account?: unknown; auth?: unknown }) {
  const account = acct(body.account);
  await phxAuth(d, account, body.auth, ["session"]);
  const row = await phxRow(d, account);
  if (!row || row.status === "pending" || row.status === "revoked" || row.status === "expired") {
    const invited = await isInvited(d, account);
    if (d.noteConnect) {            // owner: a wallet that signs in for the first time is told to the owner at once (as on Hyperliquid)
      const total = await d.noteConnect(account).catch(() => null);
      if (total) await ownerNote(d, `👋 <b>Solana-Wallet ${shortAccount(account)} hat sich verbunden</b> (Phoenix, ${invited ? "eingeladen" : "nicht eingeladen"}, noch nicht gestartet).\nVerbundene Solana-Wallets bisher: ${total}`);
    }
    // the wallet's USDC for the deposit field (read-only; null and named in `unavailable` when it cannot be read)
    const held = await d.tx.walletUsdc(account).then((b) => usdcText(b), () => null);
    // a stop that ended while something of Mark's may still be there (his key or record kept): not a dead end, the page offers "Finish stop" (I3)
    const stopping = !!row && row.status === "revoked" && (!!row.agent_key_enc || hasState(row.phx_state));
    return { following: false as const, exchange: "phoenix" as const, network: d.cfg.network, invited, stopping, ...(stopping ? { stoppingText: STOP_LEFTOVER_TEXT } : {}), pending: row?.status === "pending" ? { markKey: row.agent_address, createdAt: row.created_at } : null,
      walletUsdc: held, unavailable: held === null ? ["walletUsdc"] : [] };
  }
  const pa = await d.rpc.positionAuthorityOf(account).then((x) => x ?? "", () => null);
  const permission = pa === null ? null : pa === row.agent_address ? "mark" : pa === "" ? "none" : "other";
  const warnings: string[] = [];
  if (permission === "other" || permission === "none") warnings.push("Phoenix no longer shows Mark's permission on your account. Mark places nothing; please check your positions in Phoenix.");
  if (row.consent_version !== PHX_CONSENT_VERSION) warnings.push("Mark's terms changed. Follow again to agree, until then he opens no new trades; open trades are still managed.");
  const now = d.now();
  const fresh = !!row.last_run_at && now - Date.parse(row.last_run_at) < 3 * 3600_000;
  const since = row.last_run_at ?? row.consent_at;
  if (row.status === "active" && since && now - Date.parse(since) >= 3 * 3600_000) warnings.push("Mark has not checked your account for hours. If this stays, please contact us.");
  const view = await phxView(d, account, row);
  return { following: true as const, exchange: "phoenix" as const, status: row.status, sharePct: row.share_pct, maxDailyLossPct: row.max_daily_loss_pct, leverage: leverageOf(row), markKey: row.agent_address, permission, warnings, lastNote: fresh ? row.last_note : null, lastRunAt: row.last_run_at, network: d.cfg.network,
    accountValueUsd: view.accountValueUsd, otherSubaccountsUsd: view.otherSubaccountsUsd, trades: view.trades, unavailable: view.unavailable };
}

export async function phxPause(d: PhxDeps, body: { account?: unknown; auth?: unknown }) {
  const account = acct(body.account);
  await phxAuth(d, account, body.auth, ["pause"]);
  const row = await phxRow(d, account);
  if (!row || (row.status !== "active" && row.status !== "paused")) return fail(409, "not following");
  await d.store.update(account, { status: "paused" });
  return { ok: true as const, status: "paused" as const };
}

export async function phxResume(d: PhxDeps, body: { account?: unknown; auth?: unknown }) {
  const account = acct(body.account);
  await phxAuth(d, account, body.auth, ["resume"]);
  const row = await phxRow(d, account);
  if (!row || (row.status !== "active" && row.status !== "paused") || !row.agent_key_enc) return fail(409, "not following");
  if ((await authorityOf(d, account)) !== row.agent_address) return fail(409, "Phoenix no longer shows Mark's permission on your account. Stop and follow again.");
  await d.store.update(account, { status: "active" });
  return { ok: true as const, status: "active" as const };
}

export async function phxSettings(d: PhxDeps, body: { account?: unknown; auth?: unknown; sharePct?: unknown; maxDailyLossPct?: unknown; leverage?: unknown; riskAck?: unknown }) {
  const account = acct(body.account);
  const sp = Number(body.sharePct), ml = Number(body.maxDailyLossPct);
  if (!Number.isInteger(sp) || sp < BOUNDS.sharePct[0] || sp > BOUNDS.sharePct[1]) return fail(400, `share must be a whole number from ${BOUNDS.sharePct[0]} to ${BOUNDS.sharePct[1]}`);
  if (!Number.isInteger(ml) || ml < BOUNDS.maxDailyLossPct[0] || ml > BOUNDS.maxDailyLossPct[1]) return fail(400, `daily loss limit must be a whole number from ${BOUNDS.maxDailyLossPct[0]} to ${BOUNDS.maxDailyLossPct[1]}`);
  const withLeverage = body.leverage !== undefined && body.leverage !== null && body.leverage !== "";
  const lv = pickLeverage(body.leverage, FOLLOW_DEFAULT_LEVERAGE, FOLLOW_LEVERAGES);
  if (typeof lv === "string") return fail(400, lv);
  const ack = body.riskAck === true;
  await phxAuth(d, account, body.auth, ["settings"], withLeverage ? settingsValue(sp, ml, lv, ack) : settingsValue(sp, ml));
  const row = await phxRow(d, account);
  if (!row || (row.status !== "active" && row.status !== "paused")) return fail(409, "not following");
  { const low = dailyLossTooLow(withLeverage ? lv : leverageOf(row), ml); if (low) return fail(400, low); }
  // a change that SHRINKS Mark's trades must not shrink them to nothing (owner 01.12.2026). Anything else always goes through, and so does a
  // change while the balance is unreadable or empty: a customer is never kept from changing his settings by our reading.
  const nextLev = withLeverage ? lv : leverageOf(row);
  if (sp * nextLev < row.share_pct * leverageOf(row)) {
    const eq = await d.tx.equityUsd(account).catch(() => null);
    const small = eq !== null && eq > 0 ? phxTooSmall(eq, sp, nextLev) : null;
    if (small) return fail(400, small);
  }
  const patch: Partial<PhxRow> = { share_pct: sp, max_daily_loss_pct: ml };
  if (withLeverage) {
    const cur = leverageOf(row);
    if (lv !== cur && !enabledLeverages(d).includes(lv)) return fail(400, `leverage must be one of ${[...new Set([cur, ...enabledLeverages(d)])].sort((x, y) => x - y).join(", ")}`);
    if (lv > FOLLOW_DEFAULT_LEVERAGE && !ack && (lv !== cur || !row.leverage_ack_at)) return fail(400, RISK_WORDS);
    patch.leverage = lv;
    patch.leverage_ack_at = lv <= FOLLOW_DEFAULT_LEVERAGE ? null : lv !== cur || (ack && !row.leverage_ack_at) ? new Date(d.now()).toISOString() : row.leverage_ack_at;
  }
  await d.store.update(account, patch);
  return { ok: true as const, sharePct: sp, maxDailyLossPct: ml, leverage: leverageOf({ leverage: withLeverage ? lv : row.leverage }) };
}

// ---------- stop ----------

/** `detail` is for the server log and the owner only, never for the customer (it can carry exception text). */
type Clean = { clean: boolean; busy: boolean; detail: string };
/** Closes Mark's parts (flattenPhx, under the loop's lease) and tells whether NOTHING of Mark's is left: flat, no order id of his, no cancel waiting. */
async function cleanUp(d: PhxDeps, account: string): Promise<Clean> {
  try {
    return await d.withPort(account, async (port, entered) => {
      const once = () => flattenPhx(port, entered, undefined, { settleMs: d.settleMs });
      const nothingLeft = (flat: boolean) => flat && port.oids.size === 0 && port.cancelsWaiting().length === 0;
      let r = await once();
      if (nothingLeft(r.flat)) {
        // a trading pass that started before the pause could still have placed something: look once more
        await d.sleep(2000);
        const again = await once();
        r = { flat: again.flat, didSomething: r.didSomething || again.didSomething, text: again.didSomething ? `${r.text}; then ${again.text}` : r.text };
      }
      const left = port.oids.size ? `${port.oids.size} order id(s) of Mark's still on record` : "";
      return { clean: nothingLeft(r.flat), busy: false, detail: [r.text, left].filter(Boolean).join("; ") };
    });
  } catch (e) {
    const m = String((e as Error)?.message ?? e);
    return { clean: false, busy: /^busy/i.test(m), detail: m.slice(0, 200) };
  }
}
const NOT_DONE = (c: Clean) => c.busy
  ? "Mark is not finished yet: another run of Mark is handling your account right now. Mark's key stays stored and his stop orders stay, so nothing is left unmanaged. Please try again in a minute."
  : "Mark is not finished yet: something of his is still open or waiting on your Phoenix account. Mark's key stays stored and his stop orders stay, so nothing is left unmanaged. Please try again in a minute.";

async function revokeTx(d: PhxDeps, account: string) {
  const [bh, ixs] = await Promise.all([d.tx.latestBlockhash(), d.tx.delegateIxs(account, account)]);
  try { return { ...packCustomerTxs(account, [{ kind: "revoke", ixs }], bh), validUntilBlockHeight: bh.lastValidBlockHeight.toString() }; }
  catch (e) { console.error("phoenix stop: revoke not built:", (e as Error).message); return fail(500, "Could not build the last step right now. Please try again."); }
}

/**
 * Stop, in this order: (a) Mark's parts are closed (flattenPhx); (b) only when nothing of Mark's is left, the revoke transaction
 * (DelegateTrader back to the customer's own wallet) is returned; (c) only once the chain shows the CUSTOMER'S OWN wallet as position authority
 * (or no trader account at all) AND nothing of Mark's is left, the row becomes revoked and Mark's key and stored state are deleted.
 * Any other authority (an older key of Mark's, someone else's) keeps everything and asks for the revoke. Call it again after the revoke landed.
 */
export async function phxStop(d: PhxDeps, body: { account?: unknown; auth?: unknown }) {
  const account = acct(body.account);
  await phxAuth(d, account, body.auth, ["stop"]);
  const row = await phxRow(d, account);
  if (!row) return fail(409, "not following");
  if (!row.agent_key_enc && !hasState(row.phx_state)) {
    // Mark holds nothing here any more. Still read the chain: if a key that is neither the customer's wallet nor "no account" may trade it
    // (an older key of Mark's, someone else's), hand out the transaction that sets it back to his own wallet
    const pa0 = await authorityOf(d, account);
    if (row.status !== "revoked") await d.store.update(account, { status: "revoked" });
    if (pa0 !== undefined && pa0 !== account) {
      const t = await revokeTx(d, account);
      return { ok: false as const, finished: false, status: "revoked" as const, txs: t.txs, kinds: t.kinds, validUntilBlockHeight: t.validUntilBlockHeight,
        text: "Mark has no key of yours any more, but your Phoenix account still names another key as the one that may trade it. Sign this transaction to set it back to your own wallet." };
    }
    return { ok: true as const, finished: true, status: "revoked" as const, txs: [] as string[], text: "You already stopped trading with Mark. Mark has no key of yours any more." };
  }
  const pa = await authorityOf(d, account);
  const status = row.status === "active" ? "paused" as const : row.status;
  if (pa === row.agent_address && row.agent_key_enc) {
    // (a) Mark still holds the permission: nothing new from now on, then close what is his
    if (row.status === "active") await d.store.update(account, { status: "paused" });
    const c = await cleanUp(d, account);
    if (!c.clean) {
      console.warn(`phoenix stop ${shortAccount(account)}: not finished: ${c.detail}`);
      return { ok: false as const, finished: false, retry: true, status, txs: [] as string[], text: NOT_DONE(c) };
    }
    // (b) nothing of Mark's is left: the revoke, for the customer to sign
    const t = await revokeTx(d, account);
    return { ok: true as const, finished: false, status, txs: t.txs, kinds: t.kinds, validUntilBlockHeight: t.validUntilBlockHeight,
      text: "Mark's trades on your account are closed. Sign this last transaction to take Mark's permission away on Phoenix, then press Stop again to finish." };
  }
  if (pa !== account && pa !== undefined) {
    // another key holds the permission (an older key of Mark's, or someone else's): nothing is deleted, the customer takes it back himself
    if (row.status === "active") await d.store.update(account, { status: "paused" });
    await ownerNote(d, `⚠️ <b>Phoenix-Gast ${shortAccount(account)}</b> stoppt, aber Position Authority ist ein fremder Schlüssel (weder Marks aktueller noch die Wallet des Kunden). Nichts gelöscht, Rücknahme-Transaktion ausgegeben.`);
    const t = await revokeTx(d, account);
    return { ok: false as const, finished: false, status, txs: t.txs, kinds: t.kinds, validUntilBlockHeight: t.validUntilBlockHeight,
      text: "Your Phoenix account names another key (not Mark's current one and not your wallet) as the one that may trade it. Sign this transaction to set it back to your own wallet, then press Stop again. Nothing was deleted." };
  }
  // (c) the chain shows the customer's own wallet (or no trader account): is anything of Mark's left?
  const c = row.agent_key_enc ? await cleanUp(d, account) : { clean: false, busy: false, detail: "stored state without a key" };
  if (c.clean) {
    // the key is deleted only when a second read (after PHX_REVOKE_RECHECK_MS, "confirmed") says the same: one lagging node must not wipe it (I4)
    await d.sleep(PHX_REVOKE_RECHECK_MS);
    const pa2 = await authorityOf(d, account);
    if (pa2 !== pa) return { ok: false as const, finished: false, retry: true, status, txs: [] as string[], text: NOT_DONE({ clean: false, busy: false, detail: "authority reads differ" }) };
    await d.store.update(account, { status: "revoked", agent_key_enc: "", phx_state: {} });
    if (row.status !== "pending") await ownerNote(d, `🔴 <b>Phoenix-Gast ${shortAccount(account)}</b> hat Mark gestoppt (Berechtigung auf Phoenix zurück bei der Wallet, Schlüssel gelöscht).`);
    return { ok: true as const, finished: true, status: "revoked" as const, txs: [] as string[], text: "Mark has no permission on your Phoenix account any more and deleted his key." };
  }
  if (c.busy) return { ok: false as const, finished: false, retry: true, status, txs: [] as string[], text: NOT_DONE(c) };
  console.warn(`phoenix stop ${shortAccount(account)}: leftover after revoke: ${c.detail}`);
  await d.store.update(account, { status: "revoked" });              // Mark can do nothing there any more; the key and the record of his orders stay
  await ownerNote(d, `⚠️ <b>Phoenix-Gast ${shortAccount(account)}</b> hat gestoppt, aber auf dem Konto kann noch etwas von Mark sein (${c.detail.slice(0, 160).replace(/[<>&]/g, "")}). Schlüssel und Auftragsliste bleiben gespeichert. Bitte prüfen.`);
  return { ok: true as const, finished: true, leftover: true, status: "revoked" as const, txs: [] as string[],
    text: "Mark's permission is gone, but something of Mark's may still be on your Phoenix account (a position or an order). Mark can no longer change it: please check your positions and orders in Phoenix and close them yourself." };
}

// ---------- withdraw ----------

/** An unsigned WithdrawFunds from the customer's Phoenix account to his own wallet. Only he signs it; Mark's key cannot withdraw at all. */
export async function phxWithdrawTx(d: PhxDeps, body: { account?: unknown; auth?: unknown; amountUsdc?: unknown }) {
  const account = acct(body.account);
  const amount = usdcBaseUnits(body.amountUsdc);
  if (amount === undefined || amount <= 0n) return fail(400, `The amount must be a positive number of USDC (at most ${USDC_DECIMALS} decimals).`);
  await phxAuth(d, account, body.auth, ["withdraw"], `amount=${amount}`);
  if ((await authorityOf(d, account)) === undefined) return fail(409, "This wallet has no Phoenix account.");
  const [bh, ixs] = await Promise.all([d.tx.latestBlockhash(), d.tx.withdrawIxs(account, amount)]);
  let packed;
  try { packed = packCustomerTxs(account, [{ kind: "withdraw", ixs }], bh); }
  catch (e) { console.error("phoenix withdraw: not built:", (e as Error).message); return fail(500, "Could not build the withdrawal right now, please try again."); }
  return { ok: true as const, txs: packed.txs, kinds: packed.kinds, amount: amount.toString(), amountUsdc: usdcText(amount), validUntilBlockHeight: bh.lastValidBlockHeight.toString() };
}

// ---------- HTTP-shaped entry ----------

/** Only a request that says exchange=phoenix (body or query, exact) is a Phoenix request. Everything else stays on the Hyperliquid route, unchanged. */
export function isPhoenixRequest(req: { body?: any; query?: any }): boolean {
  const q = req.query?.exchange;
  return (req.body && typeof req.body === "object" && req.body.exchange === "phoenix") || q === "phoenix" || (Array.isArray(q) && q[0] === "phoenix");
}

export async function phxRoute(d: PhxDeps, method: string, body: any, _meta: { ip?: string } = {}): Promise<{ status: number; body: unknown }> {
  try {
    if (method === "GET") return { status: 200, body: publicPhxConfig(d) };
    if (method !== "POST") return { status: 405, body: { error: "method not allowed" } };
    const op = body && typeof body === "object" ? body.op : undefined;
    switch (op) {
      case "status": return { status: 200, body: await phxStatus(d, body) };
      case "start": return { status: 200, body: await phxStart(d, body, _meta) };
      case "opening": return { status: 200, body: await phxOpening(d, body) };
      case "openSigned": return { status: 200, body: await phxOpenSigned(d, body) };
      case "confirm": return { status: 200, body: await phxConfirm(d, body) };
      case "pause": return { status: 200, body: await phxPause(d, body) };
      case "resume": return { status: 200, body: await phxResume(d, body) };
      case "settings": return { status: 200, body: await phxSettings(d, body) };
      case "stop": return { status: 200, body: await phxStop(d, body) };
      case "withdraw": return { status: 200, body: await phxWithdrawTx(d, body) };
      default: return { status: 400, body: { error: "unknown operation" } };
    }
  } catch (e) {
    if (e instanceof FollowError) return { status: e.status, body: { error: e.message } };
    console.error("follow phoenix api crashed:", e);
    return { status: 500, body: { error: "something went wrong, please try again" } };
  }
}
