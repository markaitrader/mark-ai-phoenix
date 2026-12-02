/**
 * Phoenix (Solana perps) I/O for lib/mirror.ts: the MirrorPort for a customer's Phoenix trader account. Same contract as lib/hlexec-io.ts.
 *
 *  - Mark trades the customer's account as its POSITION AUTHORITY (delegated key: trade only, never withdraw; see scripts/phoenix-proof.ts).
 *  - Entries and closes are market IOC orders, Flight-wrapped toward Mark's builder. The fee is the builder's normal Flight fee (phxFeeBps(),
 *    ceiling 10 bps). There is NEVER a per-order fee override: the config cannot carry one and every instruction is checked before it is sent.
 *  - Stop and take profit are position conditional orders (reduce-only legs), prices rounded in the safe direction (lib/phx-markets.ts).
 *  - Mark's market orders carry a client order id = HMAC(callTagSecret, `${trader}:${callId}`) (128 bits). markNet sums the fills of those
 *    orders; anything that reduced the coin after Mark's entry and is not Mark's own close counts AGAINST Mark (safe direction).
 *  - Before every send: fee asserted, instructions checked, the builder's fee REGISTERED ON CHAIN (Flight builder state) must equal phxFeeBps()
 *    and stay <= PHX_MAX_FEE_BPS (read once per port), position authority must still be Mark (else "revoked"), the fee payer must hold >= 0.01 SOL.
 *    A wrong / unreadable registered fee: NEW entries are refused (PHX_BUILDER_FEE_MSG, nothing sent); exits (close, stop, take profit) are built
 *    NATIVE (plain Phoenix instructions without Flight, so no builder fee at all) and still go out; cancels never carry a fee. No Flight
 *    instruction ever leaves while the registered fee is wrong. Nothing here holds or needs the builder's private key (only its public address).
 *  - The fee payer pays the transaction fees and the rent; Mark signs as position authority. Keys are never logged.
 *
 * Network and SDK access sit behind PhxHttp / PhxRpc / PhxIxBuilder; the tests use fakes (no network). The real ones are at the end of the file.
 */
import { createHash, createHmac } from "node:crypto";
import {
  Direction, OrderFlags, SelfTradeBehavior, Side, StopLossOrderKind, baseLots, buildCancelConditionalOrderIx, createPhoenixClient, flight,
  getConditionalOrderCollectionDecoder, getTraderDecoder, quoteLots, ticks, type TriggerOrderParamsInput,
} from "@ellipsis-labs/rise";
import {
  address, appendTransactionMessageInstructions, compileTransaction, createKeyPairSignerFromBytes, createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc, createTransactionMessage, getBase58Encoder, getBase64EncodedWireTransaction, getBase64Encoder, getSignatureFromTransaction,
  isAddress, isSignerRole, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, signTransaction,
  type Instruction, type KeyPairSigner,
} from "@solana/kit";
import type { MirrorPort } from "./mirror.js";
import type { Action, ExOrder, Position } from "./exec.js";
import { fromTicks, parseMarkets, protectiveTicks, szDecimalsOf, toBaseLots, toTicks, type PhxMarket } from "./phx-markets.js";
import { PHX_MAX_FEE_BPS, assertFeeOk, phxBuilderAuthority, phxFeeBps } from "./phx-fee.js";
import { parsePhxClientOrderId, parsePhxCondId, phxRowSubaccount } from "./phx-ids.js";
import { computeBudgetIxs, isComputeBudgetIx, phxComputeBudget, requirePhxRpcUrl, sameIx, waitConfirmed } from "./phx-send.js";

export type PhxHttp = {
  /** GET /v1/trader/state/{authority} (raw JSON) */
  traderState(authority: string): Promise<unknown>;
  /** GET /v1/view/exchange/markets (raw JSON, see parseMarkets) */
  markets(): Promise<unknown>;
  mid(symbol: string): Promise<number | undefined>;
  /** The trader's order history since `sinceMs` (raw rows of /v1/traders/{trader}/orders_v2 of ALL its subaccounts, newest first, read with readPhxOrderHistory). Throws when it cannot be read completely. */
  orderHistory(authority: string, sinceMs: number): Promise<unknown>;
  /** GET /v1/trader/{authority}/collateral-history: the deposits / withdrawals / transfers since `sinceMs` (raw rows, all pages needed). Throws when it cannot be read completely. Needed for dayPnlUsd. */
  collateralHistory?(authority: string, sinceMs: number): Promise<unknown>;
};
export type PhxRpc = {
  /** Sends ONE transaction. signers[0] is the fee payer. Returns the signature. */
  send(ixs: Instruction[], signers: KeyPairSigner[]): Promise<string>;
  solBalance(addr: string): Promise<number>;
  /** The position authority stored in the customer's trader account (undefined = no account), read at commitment "confirmed". */
  positionAuthorityOf(trader: string): Promise<string | undefined>;
  /**
   * Free slots of the customer's conditional-orders account (capacity minus the reserved index 0 minus the active orders); an account that does not
   * exist yet counts with the capacity it is created with. undefined = unreadable. Read before an entry: its stop and take profit need 2 slots.
   */
  condSlotsFree(trader: string): Promise<number | undefined>;
  /** The fee (bps) registered on chain for this Flight builder (its BuilderState account). undefined = no account, not Flight's, inactive or unreadable. */
  builderFeeBps(builderAuthority: string): Promise<number | undefined>;
};
/** Builds Phoenix instructions (the real one wraps the SDK, Flight-configured with phxFlightConfig()). */
export type PhxIxBuilder = {
  /** `native`: a plain Phoenix instruction WITHOUT the Flight wrap (no builder fee). Only for exits while the registered builder fee is wrong. */
  marketOrder(p: { authority: string; positionAuthority: string; symbol: string; side: Side; numBaseLots: bigint; priceLimitTicks: bigint; reduceOnly: boolean; clientOrderId: bigint; native?: boolean }): Promise<Instruction[]>;
  positionConditional(p: { authority: string; positionAuthority: string; payer: string; symbol: string; greater: TriggerOrderParamsInput | null; less: TriggerOrderParamsInput | null; sizeBaseLots: bigint; native?: boolean }): Promise<Instruction[]>;
  cancelLimit(p: { authority: string; positionAuthority: string; symbol: string; orderSequenceNumber: string; priceTicks: bigint }): Promise<Instruction[]>;
  /** `leg`: the ONLY leg cancelled (gt = the greater trigger = the order's first leg, lt = the less trigger = its second, as Phoenix stores them). */
  cancelConditional(p: { authority: string; positionAuthority: string; symbol: string; conditionalOrderIndex: number; leg: "gt" | "lt" }): Promise<Instruction[]>;
};

export type PhxConnectOpts = {
  traderAuthority: string;
  markKeyB58: string;
  feePayerB58: string;
  callTagSecret: string;
  http?: PhxHttp;
  rpc?: PhxRpc;
  ixs?: PhxIxBuilder;
  env?: Record<string, string | undefined>;
  /** The ids (text) of the orders Mark placed on this account. Only these are ever recognised as Mark's or cancelled. Task 5 loads/saves them. */
  oids?: Set<string>;
  /** Called with every order Mark placed and whose id is known (local number for ExOrder.oid, the real Phoenix id as text, the call). Must be saved. */
  onOrder?: (localOid: number, realId: string, callId: number) => Promise<void> | void;
  /** Called when one of Mark's order ids is no longer Mark's (his own cancel confirmed, or absent for >= 2 reads >= 60 s apart): delete the stored row. */
  onForget?: (realId: string) => Promise<void> | void;
  /** What Mark knows about each of his order ids (last seen values, absence counters, a cancel waiting for the order to show up again). Restored from storage. */
  registryIn?: PhxRegEntry[];
  /** Called with the WHOLE registry whenever it changes (Task 5 persists it: the grace period and the tombstones must survive between runs). */
  onRegistry?: (entries: PhxRegEntry[]) => Promise<void> | void;
  /** Things the owner must hear about (once per id): an order in Mark's slot that reads differently, a stop of Mark's that vanished while his trade is open. */
  onAlert?: (text: string) => Promise<void> | void;
  /** Stops / take profits that were sent but whose id was not seen yet (restored from storage). */
  pendingIn?: PhxPending[];
  /** Called with the WHOLE current pending list whenever it changes (Task 5 persists it, so a later run adopts the order instead of placing a second one). */
  onPending?: (pending: PhxPending[]) => Promise<void> | void;
  /** The start of the current UTC day as stored by an earlier run (dayPnlUsd). */
  dayIn?: PhxDayStart;
  /** Called with a NEW day start (first read of a UTC day). Must be stored; without it, or when it throws, dayPnlUsd throws (fail closed). */
  onDay?: (d: PhxDayStart) => Promise<void> | void;
  /** Wait between re-reads of the state after placing a stop / take profit (default 400 ms). */
  settleMs?: number;
  /** Sleep (tests inject one): the re-check of a revoke waits PHX_REVOKE_RECHECK_MS with it. */
  sleep?: (ms: number) => Promise<void>;
  apiUrl?: string;
  rpcUrl?: string;
  nowMs?: () => number;
};

/** `dir`: the side of Mark's trade (1 long, -1 short), undefined when Mark never filled anything for the call. */
export type PhxMarkPart = { coin: string | undefined; net: number; dir?: 1 | -1 };
/** A stop / take profit Mark sent whose Phoenix id was not visible yet. Plain JSON (ticks as text) so it can be stored. */
/** `leg`: the trigger direction Mark sent (gt = fires above, lt = below), from his position's side. Only an order with that leg is adopted. */
/** `askPx`: the USD price Mark asked for (before the tick rounding). Mark's own order is reported at it, so mirror / exec recognise their own level. */
export type PhxPending = { symbol: string; kind: "sl" | "tp"; ticks: string; before: string[]; callId: number; atMs: number; leg?: "gt" | "lt"; askPx?: number };
/** A pending entry older than this is dropped: an order that never showed up must not let a later order of the customer be adopted as Mark's. */
export const PHX_PENDING_MAX_MS = 15 * 60_000;
/**
 * One of Mark's ids and what Mark knows about it. Absent from a state read = a TOMBSTONE: still Mark's, still shown with its last known values
 * (so no second stop is placed because of one bad read), forgotten only after PHX_FORGET_AFTER_READS reads spread over PHX_FORGET_AFTER_MS.
 * `cancelRequested`: Mark wanted it gone while it was not visible; if it shows up again it is cancelled (orphan safety net).
 */
export type PhxRegEntry = {
  realId: string; callId: number; execTicks?: string; maxLots?: string; lots?: number; percent?: number; absentSince?: number; absentReads: number; cancelRequested?: boolean;
  /** the trigger direction Mark placed it with (from his position's side): a cancel of an id with another leg is refused */
  leg?: "gt" | "lt";
  /** last read: "present" (full match, Mark's), "absent", or "other" (its slot + trigger hold an order with OTHER execution price / size: protection only) */
  seen?: "present" | "absent" | "other";
  /** the owner was already told about this id (once per id) */
  alerted?: boolean;
  /**
   * The USD price Mark asked for when he placed it (Phoenix rounds it to a whole tick, up to ~0.1 % on XRP). Mark's own order is REPORTED at this
   * price (only while it still sits on that price's tick), so lib/mirror.ts and lib/exec.ts recognise their own level. Identity stays on the ticks.
   */
  askPx?: number;
};
/** The account's equity at the first read of a UTC day (`day` = YYYY-MM-DD) and when it was read. The daily result is measured against it. */
export type PhxDayStart = { day: string; equityUsd: number; atMs: number };
export const PHX_FORGET_AFTER_READS = 2;
export const PHX_FORGET_AFTER_MS = 60_000;
export type PhxPort = MirrorPort & {
  markNet(callId: number, sinceMs: number, recover?: boolean): Promise<number>;
  ordersLastHour(): Promise<number>;
  /**
   * Today's result in USD (UTC day): equity now minus the equity at the first read of the day, minus the net deposits / withdrawals since then.
   * FAIL CLOSED: throws when the equity, the collateral history or the stored day start is not available (the caller makes no new entry).
   */
  dayPnlUsd(): Promise<number>;
  /** Throws "revoked: ..." when the customer's position authority is no longer Mark (he took the permission away). Other read problems throw without "revoked". */
  checkAuthority(): Promise<void>;
  /** null = the builder fee registered on chain is the configured one. Otherwise why not (Phoenix entries are stopped). Read once per port. */
  builderFeeProblem(): Promise<string | null>;
  /** Which coin Mark traded for this call and how much of it Mark still owns (from the tagged fills). */
  markPart(callId: number, sinceMs: number): Promise<PhxMarkPart>;
  realIdOf(oid: number): string | undefined;
  /** Cancels every order of Mark's that he wanted gone while it was not visible and that has shown up again. Returns one line per cancel. */
  sweepOrphans(): Promise<string[]>;
  /** The coin of every order of Mark's whose cancel is still waiting (it was not visible when Mark wanted it gone). While one waits, Mark is not done there. */
  cancelsWaiting(): string[];
  callOf(oid: number): number | undefined;
  readonly oids: Set<string>;
  readonly trader: string;
  readonly markKey: string;
  readonly feePayer: string;
  nowMs(): number;
  dispose(): void;
};

export const PHX_MIN_FEE_PAYER_SOL = 0.01;
/** A position authority that is not Mark is read once more after this wait (commitment "confirmed"): only two reads that agree mean "revoked". */
export const PHX_REVOKE_RECHECK_MS = 2_500;
/** Free conditional-order slots an entry needs (its stop and its take profit). Fewer (or unreadable): no new entry; exits are never held back. */
export const PHX_MIN_FREE_COND_SLOTS = 2;
/** The exact words of a revoke (the customer's position authority is no longer Mark). The loop matches exactly this phrase. */
export const PHX_REVOKED_MSG = "revoked: Mark is no longer the position authority of this account";
/** The start of the words of a refusal because the builder's fee registered on chain is not the configured one. The loop matches this phrase. */
export const PHX_BUILDER_FEE_MSG = "builder fee mismatch: the fee registered on chain for Mark's Flight builder is not the configured fee, no new Phoenix entries";
/** Market stop: the execution price only caps the slippage. Wide on purpose (like the HL adapter's 5 % band). */
export const PHX_STOP_SLIPPAGE_BPS = 500;
const EPS = 1e-9;
const FLIGHT_PROGRAM = flight.getFlightProgramAddress() as string;
/** Anchor-style instruction discriminator: the first 8 bytes of sha256("global:<name>") (as the SDK computes FLIGHT_DISCRIMINANTS). */
const anchorDisc = (name: string) => Uint8Array.from(createHash("sha256").update(`global:${name}`).digest().subarray(0, 8));
const PROXY_DISC = anchorDisc("proxy_instruction");
const PROXY_OVERRIDE_DISC = anchorDisc("proxy_instruction_with_fee_override");
const startsWith = (d: ArrayLike<number> | undefined, p: Uint8Array) => !!d && d.length >= p.length && p.every((b, i) => d[i] === b);

/** The ONLY Flight config Mark uses: the builder, nothing else (no fee override, ever). */
export function phxFlightConfig(env: Record<string, string | undefined> = process.env): { builderAuthority: string } {
  const builderAuthority = phxBuilderAuthority(env);
  if (!builderAuthority) throw new Error("PHX_BUILDER_AUTHORITY missing or not an address: Mark's Phoenix orders must go through Flight");
  return { builderAuthority };
}

/** Mark's client order id for this trader and call: the first 128 bits of HMAC-SHA256(secret, `${trader}:${callId}`). Never 0 (0 = no id). */
export function markClientOrderId(secret: string, trader: string, callId: number): bigint {
  const h = createHmac("sha256", secret).update(`${trader}:${callId}`).digest().subarray(0, 16);
  const v = BigInt("0x" + h.toString("hex"));
  return v === 0n ? 1n : v;
}

class PhxRefusal extends Error {
  /** true: the adapter itself decided not to touch this ONE order (not Mark's, protection only, ...). Never set for revoked, fee payer low or a failed send. */
  readonly cancelRefused: boolean;
  /** mirrorOnce reads this name as "the exchange said no: nothing was executed" (the call is not burnt for the customer). Only set when nothing was sent. */
  constructor(msg: string, nothingSent: boolean, cancelRefused = false) { super(msg); this.cancelRefused = cancelRefused; if (nothingSent) this.name = "ApiRequestError"; }
}
/** Refused because the builder fee registered on chain is wrong or unreadable. Never sent anything. */
class PhxBuilderFeeRefusal extends PhxRefusal {
  readonly builderFee = true;
  constructor(detail: string, nothingSent = true) { super(`${PHX_BUILDER_FEE_MSG} (${detail})`, nothingSent); }
}
/**
 * The fee (bps) in a Flight BuilderState account, read-only. undefined unless the account is owned by the Flight program, decodes, belongs to
 * exactly this builder authority and is active.
 */
export function phxBuilderFeeOf(data: Uint8Array, owner: string, builderAuthority: string): number | undefined {
  if (owner !== FLIGHT_PROGRAM) return undefined;
  try {
    const st = flight.getBuilderStateDecoder().decode(data);
    if (String(st.authorityKey) !== builderAuthority || !st.isActive) return undefined;
    const bps = Number(st.feeBps);
    return Number.isSafeInteger(bps) && bps >= 0 ? bps : undefined;
  } catch { return undefined; }
}
/** A cancel the adapter refused for that one order (the order stays where it is). Everything else (revoked, fee payer low, RPC failure) is NOT this. */
export const isPhxCancelRefusal = (e: unknown): boolean => e instanceof PhxRefusal && e.cancelRefused;

async function signerFrom(b58: string, what: string): Promise<KeyPairSigner> {
  let bytes: Uint8Array | undefined;
  try {
    bytes = new Uint8Array(getBase58Encoder().encode(String(b58 ?? "").trim()));
    if (bytes.length === 64) return await createKeyPairSignerFromBytes(bytes);
    if (bytes.length === 32) return await createKeyPairSignerFromPrivateKeyBytes(bytes);
  } catch { /* never echo the key */ } finally { bytes?.fill(0); }
  throw new Error(`${what} has the wrong format`);
}

// ---------- reading the Phoenix state (defensive: anything unreadable throws, the caller stays on the safe side) ----------

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** Phoenix row statuses that mean the order is no longer live. Anything else (also unknown words) counts as live: Mark never assumes his stop is gone. */
const DEAD = /^(cancel|filled|triggered|expired|closed|inactive|done|executed|rejected)/i;

type CondRow = { symbol: string; kind: "sl" | "tp"; id: string; triggerTicks: bigint; execTicks: bigint; maxLots: string; lots: number | undefined; percent: number | undefined };
type Snap = { collateralUsd: number; effectiveUsd: number | undefined; positions: Map<string, { units: number; valueUsd: number | undefined }>; conds: CondRow[]; limits: { symbol: string; seq: string; priceTicks: string; priceUsd: number; units: number | undefined; reduceOnly: boolean }[] };

/**
 * Subaccount 0 (cross), the only one Mark trades. No subaccounts at all = no trader account (as before). A non-empty list WITHOUT index 0 throws:
 * never another (isolated) subaccount in its place. The words avoid "not found" (callers map that to "no account").
 */
function crossSub(subs: unknown[]): Obj | undefined {
  if (!subs.length) return undefined;
  const s = subs.find((x) => isObj(x) && x.subaccountIndex === 0);
  if (!isObj(s)) throw new Error("Phoenix cross account (subaccount 0) missing from the trader state: no other subaccount is read in its place");
  return s;
}
function parseSnapshot(raw: unknown, markets: Map<string, PhxMarket>): Snap {
  const subs = isObj(raw) && isObj(raw.snapshot) ? raw.snapshot.subaccounts : undefined;
  if (!Array.isArray(subs)) throw new Error("Phoenix trader state unreadable");
  const sub = crossSub(subs);
  if (!isObj(sub)) throw new Error("Phoenix trader account not found");
  const collateralUsd = num(sub.collateral) / 1e6;                     // quote lots of USDC (6 decimals)
  if (!Number.isFinite(collateralUsd)) throw new Error("Phoenix collateral unreadable");
  const margin = isObj(sub.margin) ? sub.margin : undefined;
  const eff = margin && isObj(margin.effectiveCollateral) ? num(margin.effectiveCollateral.ui) : NaN;
  const mpos = margin && isObj(margin.positions) ? margin.positions : {};
  const lotsToUnits = (sym: string, lots: unknown) => { const m = markets.get(sym); const n = num(lots); return m && Number.isFinite(n) ? n / 10 ** m.baseLotsDecimals : NaN; };

  const positions = new Map<string, { units: number; valueUsd: number | undefined }>();
  const conds: CondRow[] = [];
  const seen = new Set<string>();
  const addConds = (symbol: string, holder: Obj) => {
    for (const [list, kind, idKey] of [["conditionalStopLossTriggers", "sl", "conditionalStopLossId"], ["conditionalTakeProfitTriggers", "tp", "conditionalTakeProfitId"]] as const) {
      for (const r of arr(holder[list])) {
        if (!isObj(r) || !isObj(r.trigger)) throw new Error("Phoenix conditional order unreadable");
        if (typeof r.status === "string" && DEAD.test(r.status)) continue;
        const id = String(r[idKey] ?? "");
        const key = `${symbol}:${kind}:${id}`;
        if (!id || seen.has(key)) continue;
        seen.add(key);
        const t = r.trigger;
        const max = num(t.maxSizeLots), filled = num(t.filledSizeLots);
        const lots = Number.isFinite(max) ? max - (Number.isFinite(filled) ? filled : 0) : undefined;
        conds.push({ symbol, kind, id, triggerTicks: BigInt(String(t.triggerPriceTicks)), execTicks: BigInt(String(t.executionPriceTicks ?? t.triggerPriceTicks)), maxLots: String(t.maxSizeLots ?? ""), lots: t.usePercent === true ? undefined : lots, percent: t.usePercent === true ? num(t.percent) : undefined });
      }
    }
  };
  for (const p of arr(sub.positions)) {
    if (!isObj(p) || typeof p.symbol !== "string") throw new Error("Phoenix position unreadable");
    const symbol = p.symbol.toUpperCase();
    let units = num(p.basePositionUnits);
    if (!Number.isFinite(units)) units = lotsToUnits(symbol, p.basePositionLots);
    if (!Number.isFinite(units)) throw new Error(`Phoenix position size unreadable (${symbol})`);
    const mv = isObj(mpos[p.symbol]) && isObj((mpos[p.symbol] as Obj).positionValue) ? Math.abs(num(((mpos[p.symbol] as Obj).positionValue as Obj).ui)) : NaN;
    const entry = num(p.entryPriceUsd);
    const valueUsd = Number.isFinite(mv) ? mv : Number.isFinite(entry) ? Math.abs(units) * entry : undefined;
    if (units !== 0) positions.set(symbol, { units, valueUsd });
    addConds(symbol, p);
  }
  for (const t of arr(sub.triggers)) if (isObj(t) && typeof t.symbol === "string") addConds(t.symbol.toUpperCase(), t);
  const limits: Snap["limits"] = [];
  for (const ev of arr(sub.orders)) {
    if (!isObj(ev) || typeof ev.symbol !== "string") continue;
    const symbol = ev.symbol.toUpperCase();
    for (const r of arr(ev.orders)) {
      if (!isObj(r) || typeof r.orderSequenceNumber !== "string") throw new Error("Phoenix order unreadable");
      if (typeof r.status === "string" && DEAD.test(r.status)) continue;
      let units = num(r.sizeRemainingUnits);
      if (!Number.isFinite(units)) units = lotsToUnits(symbol, r.sizeRemainingLots);
      limits.push({ symbol, seq: r.orderSequenceNumber, priceTicks: String(r.priceTicks ?? ""), priceUsd: num(r.priceUsd), units: Number.isFinite(units) ? units : undefined, reduceOnly: r.reduceOnly === true });
    }
  }
  return { collateralUsd, effectiveUsd: Number.isFinite(eff) ? eff : undefined, positions, conds, limits };
}

export type HistRow = { symbol: string; cid: bigint | null; sign: 1 | -1; filled: number; key: [number, number, number, number]; ts: number };
/** Ordering keys of a history row: all must be real numbers, otherwise nothing can be said about what came after Mark's entry. */
const orderKey = (v: unknown, what: string): number => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`Phoenix order history row has no readable ${what}`);
  return n;
};
/**
 * The rows of Mark's account (subaccount 0, cross) from an orders_v2 read. orders_v2 returns EVERY subaccount of the user (isolated positions in
 * subaccounts 1..n): those rows are dropped, they are never Mark's and never touch his part. A row that does not say its subaccount is kept in
 * the safe direction only: its client id is ignored (never Mark's own fill), but a reduction on the coin still counts against Mark (`unknownSub`).
 */
export function parsePhxHistory(raw: unknown): HistRow[] & { unknownSub?: number } {
  const rows = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.data) ? raw.data : undefined;
  if (!rows) throw new Error("Phoenix order history unreadable");
  const out: HistRow[] & { unknownSub?: number } = [];
  let unknownSub = 0;
  for (const r of rows) {
    if (!isObj(r) || typeof r.marketSymbol !== "string" || !isObj(r.intended) || typeof r.intended.side !== "string") throw new Error("Phoenix order history row unreadable");
    const sub = phxRowSubaccount(r);
    if (sub !== undefined && sub !== 0) continue;                 // another subaccount (isolated): not the account Mark trades
    const side = r.intended.side;
    const sign = /^(bid|buy)/i.test(side) ? 1 : /^(ask|sell)/i.test(side) ? -1 : 0;
    if (!sign) throw new Error(`Phoenix order side unreadable: ${side}`);
    const before = isObj(r.fillBeforePlacement) ? num(r.fillBeforePlacement.totalBaseQtyFilled) : 0;
    const cos = isObj(r.currentOrderState) ? r.currentOrderState : undefined;
    const after = cos && cos.filledBaseQty !== undefined && cos.filledBaseQty !== null ? num(cos.filledBaseQty) : 0;
    const filled = before + after;
    if (!Number.isFinite(filled) || filled < 0) throw new Error("Phoenix fill size unreadable");
    let cid = parsePhxClientOrderId(r.intended.clientOrderId);
    if (sub === undefined) { unknownSub++; cid = null; }
    const key: HistRow["key"] = [orderKey(r.slot, "slot"), orderKey(r.slotIndex, "slotIndex"), orderKey(r.instructionIndex, "instructionIndex"), orderKey(r.eventIndex, "eventIndex")];
    out.push({ symbol: r.marketSymbol.toUpperCase(), cid, sign: sign as 1 | -1, filled, key, ts: Date.parse(String(r.createdAt ?? "")) });
  }
  if (unknownSub) { out.unknownSub = unknownSub; console.warn(`phoenix: ${unknownSub} order history row(s) without a subaccount index: counted against Mark only`); }
  return out;
}
const cmpKey = (a: HistRow, b: HistRow) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2] || a.key[3] - b.key[3];

/**
 * What Mark owns for one call, from the order history. Mark's tagged fills give the size (opens +, closes -). Every OTHER fill on that coin after
 * Mark's first fill that goes against Mark's side (Mark's own stop / take profit firing, the customer reducing by hand) counts against Mark:
 * when in doubt Mark owns less, never more. An addition by someone else is never counted as Mark's.
 */
export function markPartFromHistory(rows: HistRow[], cid: bigint): PhxMarkPart {
  const mine = rows.filter((r) => r.cid === cid && r.filled > EPS).sort(cmpKey);
  if (!mine.length) return { coin: undefined, net: 0 };
  const coin = mine[0].symbol;
  if (mine.some((r) => r.symbol !== coin)) throw new Error("Mark's id for one call appears on two coins");
  const dir = mine[0].sign;
  let net = mine.reduce((a, r) => a + r.sign * dir * r.filled, 0);
  for (const r of rows) if (r.cid !== cid && r.symbol === coin && r.filled > EPS && r.sign === -dir && cmpKey(r, mine[0]) > 0) net -= r.filled;
  return { coin, net: Math.max(0, Math.round(net * 1e8) / 1e8), dir };
}

// ---------- the daily result (dayPnlUsd) ----------

/** The subaccount Mark trades (index 0, else the first), as parseSnapshot picks it. */
function sub0(raw: unknown): Obj {
  const subs = isObj(raw) && isObj(raw.snapshot) ? raw.snapshot.subaccounts : undefined;
  if (!Array.isArray(subs)) throw new Error("Phoenix trader state unreadable");
  const sub = crossSub(subs);
  if (!isObj(sub)) throw new Error("Phoenix trader account not found");
  return sub;
}
/**
 * The account balance a customer sees, read-only from one trader state snapshot: the same formula as the port's balanceUsd() (collateral, never more
 * than the effective collateral, never below 0, cents), but without a port, so no registry, no lease and no write. Throws when unreadable.
 */
export function phxBalanceUsd(raw: unknown): number {
  const subs = isObj(raw) && isObj(raw.snapshot) ? raw.snapshot.subaccounts : undefined;
  if (!Array.isArray(subs)) throw new Error("Phoenix trader state unreadable");
  const sub = crossSub(subs);
  if (!isObj(sub)) throw new Error("Phoenix trader account not found");
  const collateralUsd = num(sub.collateral) / 1e6;
  if (!Number.isFinite(collateralUsd)) throw new Error("Phoenix collateral unreadable");
  const margin = isObj(sub.margin) ? sub.margin : undefined;
  const eff = margin && isObj(margin.effectiveCollateral) ? num(margin.effectiveCollateral.ui) : NaN;
  return Math.round(Math.max(0, !Number.isFinite(eff) ? collateralUsd : Math.min(collateralUsd, eff)) * 100) / 100;
}
/**
 * USDC collateral the customer holds in his OTHER Phoenix subaccounts (index != 0: isolated positions, Phoenix's own app puts them there). Mark
 * never trades or reads them for sizing; the page only mentions them. Throws when the state or one of those amounts cannot be read.
 */
export function phxOtherSubaccountsUsd(raw: unknown): number {
  const subs = isObj(raw) && isObj(raw.snapshot) ? raw.snapshot.subaccounts : undefined;
  if (!Array.isArray(subs)) throw new Error("Phoenix trader state unreadable");
  let sum = 0;
  for (const s of subs) {
    if (!isObj(s) || s.subaccountIndex === 0) continue;
    const c = num(s.collateral) / 1e6;
    if (!Number.isFinite(c)) throw new Error("Phoenix collateral unreadable");
    sum += Math.max(0, c);
  }
  return Math.round(sum * 100) / 100;
}
/** The account's equity in USD: margin.portfolioValue, else collateral (quote lots, 6 decimals) plus margin.unrealizedPnl. Unknown throws. */
export function phxEquityUsd(raw: unknown): number {
  const sub = sub0(raw);
  const m = isObj(sub.margin) ? sub.margin : undefined;
  const pv = m && isObj(m.portfolioValue) ? num(m.portfolioValue.ui) : NaN;
  if (Number.isFinite(pv)) return pv;
  const col = num(sub.collateral) / 1e6, upnl = m && isObj(m.unrealizedPnl) ? num(m.unrealizedPnl.ui) : NaN;
  if (Number.isFinite(col) && Number.isFinite(upnl)) return col + upnl;
  throw new Error("Phoenix equity unreadable: the daily loss limit cannot be checked");
}
/**
 * Net money moved INTO the account after `sinceMs` (USD), from collateral-history rows: deposits +, withdrawals -, transfers by their sign.
 * Amounts are USDC native units (6 decimals); a timestamp below 1e12 is read as seconds. Only subaccount 0 (or rows without one) counts.
 * A transfer without a sign counts as money IN: that makes the day's result look worse, never better (the safe direction). Anything unreadable throws.
 */
export function phxNetFlowsUsd(raw: unknown, sinceMs: number): number {
  const rows = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.data) ? raw.data : undefined;
  if (!rows) throw new Error("Phoenix collateral history unreadable");
  let net = 0;
  for (const r of rows) {
    if (!isObj(r) || typeof r.eventType !== "string") throw new Error("Phoenix collateral history row unreadable");
    const amt = num(r.amount);
    let ts = num(r.timestamp);
    if (!Number.isFinite(amt) || !Number.isFinite(ts)) throw new Error("Phoenix collateral history row unreadable");
    if (ts < 1e12) ts *= 1000;
    if (!(ts > sinceMs)) continue;
    const subIx = r.traderSubaccountIndex;
    if (subIx !== undefined && subIx !== null && Number(subIx) !== 0) continue;
    const usd = amt / 1e6;
    const t = r.eventType.toLowerCase();
    if (t === "deposit") net += Math.abs(usd);
    else if (t === "withdrawal" || t === "withdraw") net -= Math.abs(usd);
    else if (t === "transfer") net += usd;
    else throw new Error(`Phoenix collateral event of unknown kind: ${r.eventType.slice(0, 20)}`);
  }
  return Math.round(net * 1e6) / 1e6;
}
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** A stored "price Mark asked for" that can be used at all (storage may hand back anything). */
const okAsk = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

// ---------- the port ----------

export async function connectPhx(opts: PhxConnectOpts): Promise<PhxPort> {
  const env = opts.env ?? process.env;
  const feeBps = phxFeeBps(env);                       // first: a fee above the ceiling stops everything before anything is read or sent
  const flightCfg = phxFlightConfig(env);
  const trader = String(opts.traderAuthority ?? "").trim();
  if (!isAddress(trader)) throw new Error("trader authority is not a Solana address");
  const secret = String(opts.callTagSecret ?? "");
  if (secret.length < 16) throw new Error("callTagSecret missing or too short");
  const mark = await signerFrom(opts.markKeyB58, "Mark key");
  const payer = await signerFrom(opts.feePayerB58, "fee payer key");
  if (mark.address === trader) throw new Error("the trader account must not be Mark's own key");
  const nowMs = opts.nowMs ?? (() => Date.now());
  const settle = opts.settleMs ?? 400;
  const apiUrl = opts.apiUrl ?? env.PHOENIX_API_URL ?? "https://perp-api.phoenix.trade";
  const cbIxs = computeBudgetIxs(phxComputeBudget(env));        // every transaction starts with exactly these (a bad env value stops here)
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let real: ReturnType<typeof realPhx> | undefined;
  // the real network side only with Mark's own RPC: no silent public fallback (I8)
  const realOnce = () => (real ??= realPhx({ apiUrl, rpcUrl: opts.rpcUrl ?? requirePhxRpcUrl(env), flight: flightCfg }));
  const http = opts.http ?? realOnce().http;
  const rpc = opts.rpc ?? realOnce().rpc;
  const ix = opts.ixs ?? realOnce().ixs;
  const markets = parseMarkets(await http.markets());
  if (!markets.size) throw new Error("no Phoenix markets readable");
  const market = (coin: string) => markets.get(coin.toUpperCase());

  const oids = opts.oids ?? new Set<string>();
  const limId = (l: Snap["limits"][number]) => `lim:${l.symbol}:${l.seq}:${l.priceTicks}`;
  const localByReal = new Map<string, number>(), realByLocal = new Map<number, string>();
  let nextLocal = -1;
  /** ExOrder.oid must be a number: a Phoenix sequence number that is a safe integer is used as it is, everything else gets a stable negative local number. */
  const localOf = (realId: string, natural?: string): number => {
    const have = localByReal.get(realId);
    if (have !== undefined) return have;
    let n: number;
    if (natural && /^\d+$/.test(natural) && BigInt(natural) <= BigInt(Number.MAX_SAFE_INTEGER) && !realByLocal.has(Number(natural))) n = Number(natural);
    else n = nextLocal--;
    localByReal.set(realId, n); realByLocal.set(n, realId);
    return n;
  };
  const reg = new Map<string, PhxRegEntry>();
  // defence in depth: when the caller hands over Mark's stored ids, a registry entry for any other id is dropped (never claimed, never cancelled)
  for (const e of opts.registryIn ?? []) { if (opts.oids && !opts.oids.has(e.realId)) continue; reg.set(e.realId, { ...e }); oids.add(e.realId); }
  const entryOf = (realId: string): PhxRegEntry => {
    let e = reg.get(realId);
    if (!e) { e = { realId, callId: 0, absentReads: 0 }; reg.set(realId, e); }
    return e;
  };
  const regChanged = async () => { await opts.onRegistry?.([...reg.values()].map((e) => ({ ...e }))); };
  // a NEW placement of Mark's: a fresh entry (a cancel that waited for an older order with this id is void: the id is Mark's new order now, M1)
  const register = async (realId: string, callId: number, row?: CondRow, leg?: "gt" | "lt", askPx?: number) => {
    const local = localOf(realId);
    oids.add(realId);
    reg.set(realId, { realId, callId, absentReads: 0, ...(row ? { execTicks: String(row.execTicks), maxLots: row.maxLots, lots: row.lots, percent: row.percent } : {}), ...(leg ? { leg } : {}), ...(okAsk(askPx) ? { askPx } : {}) });
    await opts.onOrder?.(local, realId, callId);
    await regChanged();
  };
  const forget = async (realId: string) => {
    const had = oids.delete(realId);
    reg.delete(realId);
    if (!had) return;
    await opts.onForget?.(realId);
    await regChanged();
  };
  /** Identity of a conditional order: slot index + kind + trigger price. Execution price and size are only secondary (Phoenix may show them differently). */
  const condId = (c: CondRow) => `cond:${c.symbol}:${c.id}:${c.kind}:${c.triggerTicks}`;
  /** stops / take profits that were sent but whose id was not visible yet: the next state read that shows them registers them */
  const pending: PhxPending[] = (opts.pendingIn ?? []).map((p) => ({ ...p, before: [...p.before] }));
  const pendingChanged = async () => { await opts.onPending?.(pending.map((p) => ({ ...p, before: [...p.before] }))); };

  /** The owner hook must never break a state read or lose a forget: whatever it throws is dropped. */
  const alert = async (text: string) => { try { await opts.onAlert?.(text); } catch { /* the alert is lost, the state read goes on */ } };
  /** A conditional order of Mark's was forgotten: tell the owner when Mark's trade on that coin is still open (a new one will be placed by the next pass). */
  const vanished = async (realId: string, callId: number) => {
    const [, sym, , kind] = realId.split(":");
    const what = kind === "sl" ? "stop" : "take profit";
    let open: boolean | undefined;
    if (callId > 0) { try { open = (await markPart(callId, nowMs() - 90 * 86_400_000)).net > EPS; } catch { open = undefined; } }
    if (open === false) return;
    await alert(open ? `${sym}: Mark's ${what} vanished while his trade is still open, re-placed` : `${sym}: Mark's ${what} vanished and it could not be checked whether his trade is still open: please check it by hand`);
  };
  type View = Snap & { claimed: Map<string, CondRow>; foreign: Set<CondRow> };
  const readSnap = async (): Promise<View> => {
    const s = parseSnapshot(await http.traderState(trader), markets);
    const now = nowMs();
    let changed = false;
    for (let i = pending.length - 1; i >= 0; i--) {
      const p = pending[i];
      if (!(now - p.atMs <= PHX_PENDING_MAX_MS)) { pending.splice(i, 1); changed = true; continue; }          // expired first: it adopts nothing
      const fits = (c: CondRow) => c.symbol === p.symbol && c.kind === p.kind && String(c.triggerTicks) === p.ticks && !p.before.includes(condId(c))
        && (!p.leg || parsePhxCondId(c.id)?.leg === p.leg);                    // only the leg Mark sent (a sent order always has it)
      // a new id first; else an id of Mark's whose cancel waits (an old order that was not visible): Mark just placed this order there, it is his
      // new one and must not be swept as the old orphan (M1)
      const hit = s.conds.find((c) => fits(c) && !oids.has(condId(c))) ?? s.conds.find((c) => fits(c) && oids.has(condId(c)) && reg.get(condId(c))?.cancelRequested === true);
      if (hit) { pending.splice(i, 1); changed = true; await register(condId(hit), p.callId, hit, p.leg, p.askPx); }
    }
    if (changed) await pendingChanged();
    // Mark's registered ids against this read. An order is claimed as Mark's ONLY when it matches everything Mark saved (slot, kind, trigger,
    // execution price, size). Never touching a customer's order outranks tidy cleanup:
    //  - absent: a tombstone, shown with its last known values, forgotten only after the grace period;
    //  - same slot + trigger but other execution price / size: PROTECTION ONLY. Shown (with Mark's saved values) so no second stop is placed,
    //    but never claimed, never cancelled, never swept; the owner is told once. It counts toward the grace period like an absence.
    const claimed = new Map<string, CondRow>(), foreign = new Set<CondRow>();
    let rchanged = false;
    for (const r of [...oids]) {
      if (!r.startsWith("cond:") && !r.startsWith("lim:")) continue;
      const e = entryOf(r);
      let present = false;
      if (r.startsWith("cond:")) {
        const row = s.conds.find((c) => condId(c) === r);
        const full = row && (e.execTicks === undefined || (String(row.execTicks) === e.execTicks && row.maxLots === e.maxLots));
        if (row && full) {
          present = true;
          claimed.set(r, row);
          if (e.seen !== "present" || e.absentReads || e.absentSince !== undefined || e.execTicks !== String(row.execTicks) || e.maxLots !== row.maxLots || e.lots !== row.lots || e.percent !== row.percent) {
            Object.assign(e, { seen: "present", absentReads: 0, absentSince: undefined, execTicks: String(row.execTicks), maxLots: row.maxLots, lots: row.lots, percent: row.percent });
            rchanged = true;
          }
        } else if (row) {
          foreign.add(row);
          if (e.seen !== "other") { e.seen = "other"; rchanged = true; }
          if (!e.alerted) {
            e.alerted = true; rchanged = true;
            const [, sym, , kind] = r.split(":");
            await alert(`${sym}: the order in Mark's ${kind === "sl" ? "stop" : "take profit"} slot reads differently (execution price or size), not touched: please check it by hand`);
          }
        } else if (e.seen !== "absent") { e.seen = "absent"; rchanged = true; }
      } else present = s.limits.some((l) => limId(l) === r);
      if (present) continue;
      if (!e.absentReads) e.absentSince = now;
      e.absentReads++;
      rchanged = true;
      if (e.absentReads >= PHX_FORGET_AFTER_READS && now - (e.absentSince ?? now) >= PHX_FORGET_AFTER_MS) {
        const callId = e.callId;
        await forget(r); rchanged = false;
        if (r.startsWith("cond:") && !e.cancelRequested) await vanished(r, callId);
        else if (e.cancelRequested) await alert(`${r.split(":")[1]}: an order Mark wanted removed was never seen again (its cancel never went out): please check it by hand`);
      }
    }
    if (rchanged) await regChanged();
    return Object.assign(s, { claimed, foreign });
  };

  const condOrder = (symbol: string, kind: "sl" | "tp", trig: bigint, exec: bigint, lots: number | undefined, percent: number | undefined, oid: number, mark: boolean, s: Snap, askPx?: number): ExOrder | undefined => {
    const m = markets.get(symbol);
    if (!m) return undefined;
    // Mark's own order: the price he asked for, when it still sits on that price's tick (within one tick of the trigger). Foreign: the tick price.
    const tickPx = fromTicks(trig, m);
    const px = mark && okAsk(askPx) && Math.abs(askPx - tickPx) <= Math.abs(fromTicks(trig + 1n, m) - tickPx) * (1 + 1e-9) ? askPx : tickPx;
    const pos = s.positions.get(symbol);
    const sz = lots !== undefined ? lots / 10 ** m.baseLotsDecimals : percent !== undefined && pos ? (Math.abs(pos.units) * percent) / 100 : undefined;
    const base = { oid, coin: symbol, reduceOnly: true, sz, mark };
    // a stop is a trigger order; a take profit (limit kind) is shown like a resting reduce-only limit at its price, the way lib/exec.ts expects it
    return kind === "sl" ? { ...base, isTrigger: true, triggerPx: px, limitPx: fromTicks(exec, m) } : { ...base, isTrigger: false, limitPx: px };
  };
  const ordersOf = (s: View): ExOrder[] => {
    const out: ExOrder[] = [];
    for (const c of s.conds) {
      const pk = condId(c), theirs = s.foreign.has(c);
      const realId = theirs ? `${pk}~${c.execTicks}:${c.maxLots}` : pk;            // a reused slot gets its own id: it never shares Mark's
      const mine = !theirs && oids.has(pk);
      const o = condOrder(c.symbol, c.kind, c.triggerTicks, c.execTicks, c.lots, c.percent, localOf(realId), mine, s, mine ? reg.get(pk)?.askPx : undefined);
      if (o) out.push(o);
    }
    // tombstones: Mark's order missing from this read is still shown with its last known values (no duplicate stop because of one bad read)
    for (const e of reg.values()) {
      if (!e.realId.startsWith("cond:") || !e.absentReads || e.cancelRequested || e.execTicks === undefined || !oids.has(e.realId)) continue;
      const [, symbol, , kind, trig] = e.realId.split(":");
      const o = condOrder(symbol, kind as "sl" | "tp", BigInt(trig), BigInt(e.execTicks), e.lots, e.percent, localOf(e.realId), true, s, e.askPx);
      if (o) out.push(o);
    }
    for (const l of s.limits) {
      const realId = limId(l);
      out.push({ oid: localOf(realId, l.seq), coin: l.symbol, reduceOnly: l.reduceOnly, isTrigger: false, limitPx: l.priceUsd, sz: l.units, mark: oids.has(realId) });
    }
    return out;
  };

  let day: PhxDayStart | undefined = opts.dayIn && Number.isFinite(opts.dayIn.equityUsd) && Number.isFinite(opts.dayIn.atMs) ? { ...opts.dayIn } : undefined;
  const dayPnlUsd = async (): Promise<number> => {
    const now = nowMs();
    if (!day || day.day !== utcDay(now)) {
      const equity = phxEquityUsd(await http.traderState(trader));      // the raw read: no registry side effects here
      if (!opts.onDay) throw new Error("Phoenix day start cannot be stored: no new entry (daily loss limit unknown)");
      const d = { day: utcDay(now), equityUsd: equity, atMs: now };
      await opts.onDay(d);                                               // a failed save throws: a start that is not stored would restart every run
      day = d;
      return 0;
    }
    if (!http.collateralHistory) throw new Error("Phoenix collateral history not available: daily loss limit unknown");
    // the history is read BEFORE and AFTER the equity; the lower of the two results counts. A withdrawal or a deposit landing between the reads
    // can then never make the day look better than it is (before-read: right for a withdrawal in between, after-read: right for a deposit).
    const d = day;
    const flowsBefore = phxNetFlowsUsd(await http.collateralHistory(trader, d.atMs), d.atMs);
    const equity = phxEquityUsd(await http.traderState(trader));
    const flowsAfter = phxNetFlowsUsd(await http.collateralHistory(trader, d.atMs), d.atMs);
    return Math.round(Math.min(equity - d.equityUsd - flowsBefore, equity - d.equityUsd - flowsAfter) * 100) / 100;
  };
  /**
   * Is Mark still the position authority? A read that says no is read ONCE more after PHX_REVOKE_RECHECK_MS (both at "confirmed"): only two
   * reads that agree mean revoked (one lagging RPC node must not end a customer's follow). No account / unreadable throws (never "revoked").
   */
  const markIsAuthority = async (): Promise<boolean> => {
    const a = await rpc.positionAuthorityOf(trader);
    if (a === undefined) throw new Error("Phoenix trader account not found (position authority unreadable)");
    if (a === mark.address) return true;
    await sleep(PHX_REVOKE_RECHECK_MS);
    const b = await rpc.positionAuthorityOf(trader);
    if (b === mark.address) return true;
    if (b === undefined) throw new Error("Phoenix trader account not found (position authority unreadable)");
    return false;
  };
  const checkAuthority = async (): Promise<void> => {
    if (!(await markIsAuthority())) throw new Error(PHX_REVOKED_MSG);
  };

  // the builder's fee as registered ON CHAIN, read once per port (one read per run): whoever holds the builder key can change it, and every
  // Flight-wrapped order of Mark's pays it. Unreadable counts as wrong (fail closed for entries).
  let feeRead: Promise<string | null> | undefined;
  const builderFeeProblem = (): Promise<string | null> => (feeRead ??= (async () => {
    const want = phxFeeBps(env);
    let got: number | undefined;
    try { got = await rpc.builderFeeBps(flightCfg.builderAuthority); } catch { got = undefined; }
    if (got === undefined || !Number.isFinite(got)) return `registered builder fee unreadable, configured ${want} bps`;
    if (got > PHX_MAX_FEE_BPS) return `registered ${got} bps is above the ceiling of ${PHX_MAX_FEE_BPS} bps, configured ${want} bps`;
    if (got !== want) return `registered ${got} bps, configured ${want} bps`;
    return null;
  })());

  const markPart = async (callId: number, sinceMs: number): Promise<PhxMarkPart> => markPartFromHistory(parsePhxHistory(await http.orderHistory(trader, sinceMs)), markClientOrderId(secret, trader, callId));

  /** Everything that must hold for ONE transaction, checked right before it is sent. */
  /** `flight`: exactly one Flight wrap (Mark's market orders); `native`: none at all (exits while the builder fee is wrong); `any`: either. */
  type Wrap = "flight" | "native" | "any";
  const checkIxs = (ixs: Instruction[], wrap: Wrap): number => {
    if (ixs.length <= cbIxs.length) throw new Error("nothing to send");
    let wrapped = 0;
    for (const [n, i] of ixs.entries()) {
      // the compute budget: exactly the instructions Mark puts at the front, nothing else of that program anywhere (I6)
      if (n < cbIxs.length) { if (!sameIx(i, cbIxs[n]!)) throw new Error("the compute budget is not Mark's own: refused"); continue; }
      if (isComputeBudgetIx(i)) throw new Error("Compute Budget instruction Mark did not add: refused");
      if (i.programAddress === FLIGHT_PROGRAM) {
        if (startsWith(i.data, PROXY_OVERRIDE_DISC) || !startsWith(i.data, PROXY_DISC)) throw new Error("Flight instruction with a fee override or of an unknown kind: refused");
        if (i.accounts?.[2]?.address !== flightCfg.builderAuthority) throw new Error("Flight instruction for another builder: refused");
        wrapped++;
      }
      for (const a of i.accounts ?? []) if (isSignerRole(a.role) && a.address !== mark.address && a.address !== payer.address) throw new Error("instruction needs a signature Mark does not hold: refused");
    }
    if (wrap === "flight" && wrapped !== 1) throw new Error("market order is not Flight-wrapped (no builder fee path): refused");
    if (wrap === "native" && wrapped !== 0) throw new Error("exit meant to go out without Flight carries a Flight wrap: refused");
    return wrapped;
  };
  /** Sends ONE transaction (compute budget first). Every error thrown BEFORE rpc.send is a PhxRefusal: this transaction was not sent (I1). */
  const send = async (built: Instruction[], wrap: Wrap, nothingSent: boolean): Promise<string> => {
    const no = (m: string) => new PhxRefusal(m, nothingSent);
    const ixs = [...cbIxs, ...built];
    try {
      assertFeeOk(phxFeeBps(env));
      const wrapped = checkIxs(ixs, wrap);
      if (wrapped > 0) { const bad = await builderFeeProblem(); if (bad) throw new PhxBuilderFeeRefusal(bad, nothingSent); }      // no Flight instruction leaves while the registered fee is wrong
      if (!(await markIsAuthority())) throw no(PHX_REVOKED_MSG);
      const sol = await rpc.solBalance(payer.address);
      if (!(sol >= PHX_MIN_FEE_PAYER_SOL)) throw no(`fee payer low: ${Number.isFinite(sol) ? sol : "?"} SOL, needs ${PHX_MIN_FEE_PAYER_SOL}`);
    } catch (e) { throw e instanceof PhxRefusal ? e : no(String((e as Error)?.message ?? e)); }
    return rpc.send(ixs, payer.address === mark.address ? [payer] : [payer, mark]);
  };

  /**
   * After Mark cancelled ONE leg of a conditional order: if Phoenix still shows that order on three reads, the owner is told (the leg mapping or
   * the cancel did not work; the order is no longer Mark's record and is never touched again, it must be checked by hand). Raw reads: no registry change.
   */
  const stillThere = async (realId: string, symbol: string): Promise<void> => {
    for (let i = 0; i < 3; i++) {
      if (settle > 0) await sleep(settle);
      try { if (!parseSnapshot(await http.traderState(trader), markets).conds.some((c) => condId(c) === realId)) return; } catch { return; }
    }
    await alert(`${symbol}: Mark cancelled his ${realId.split(":")[3] === "sl" ? "stop" : "take profit"} but Phoenix still shows it: please check it by hand`);
  };
  const apply = async (actions: Action[], ctx?: { callId: number }): Promise<string[]> => {
    const log: string[] = [];
    let sent = false;
    const no = (m: string) => new PhxRefusal(m, !sent);
    const refuse = (m: string) => new PhxRefusal(m, !sent, true);      // a cancel refused for that one order (flattenPhx tells it apart from revoked / RPC failure)
    for (const a of actions) {
      const m = market(a.coin);
      if (!m) throw no(`unknown coin ${a.coin}`);
      if (a.type === "open" || a.type === "close") {
        if (a.type === "open" && !ctx) throw no("an entry is never sent without the call it belongs to (Mark's id)");
        const lots = toBaseLots(a.size, m);
        if (lots <= 0n) throw no(`${a.type} ${a.coin}: size ${a.size} is below one lot`);
        const px = toTicks(a.limitPx, m);
        if (px === undefined) throw no(`${a.type} ${a.coin}: bad price ${a.limitPx}`);
        const feeBad = await builderFeeProblem();
        if (feeBad && a.type === "open") throw new PhxBuilderFeeRefusal(feeBad, !sent);    // a NEW entry: never without the right fee
        if (a.type === "open") {
          // an entry must be able to get its stop AND its take profit: never open a position whose protection has no slot (fail closed; exits never wait)
          let free: number | undefined;
          try { free = await rpc.condSlotsFree(trader); } catch { free = undefined; }
          if (!(typeof free === "number" && free >= PHX_MIN_FREE_COND_SLOTS)) throw no(`no new entry: ${typeof free === "number" ? `only ${free} conditional order slot(s) free on this Phoenix account` : "the free conditional order slots of this Phoenix account could not be read"}, stop and take profit need ${PHX_MIN_FREE_COND_SLOTS}`);
        }
        const native = !!feeBad;                                 // a close while the fee is wrong: native, no builder fee, it still goes out
        const ixs = await ix.marketOrder({ authority: trader, positionAuthority: mark.address, symbol: m.symbol, side: a.isBuy ? Side.Bid : Side.Ask, numBaseLots: lots, priceLimitTicks: px, reduceOnly: a.type === "close", clientOrderId: ctx ? markClientOrderId(secret, trader, ctx.callId) : 0n, ...(native ? { native: true } : {}) });
        const sig = await send(ixs, native ? "native" : "flight", !sent); sent = true;
        log.push(`${a.type} ${a.coin} ${a.type === "open" ? (a.isBuy ? "long " : "short ") : ""}${Number(lots) / 10 ** m.baseLotsDecimals}: sent ${sig}`);
      } else if (a.type === "placeStop" || a.type === "placeTp") {
        const kind = a.type === "placeStop" ? "sl" : "tp";
        const long = !a.isBuy;                           // the closing side sells = the position is long
        const px = a.type === "placeStop" ? a.triggerPx : a.limitPx;
        const t = protectiveTicks(kind === "sl" ? "stop" : "tp", long, px, m);
        if (t === undefined) throw no(`${a.type} ${a.coin}: bad price ${px}`);
        const lots = toBaseLots(a.size, m);
        if (lots <= 0n) throw no(`${a.type} ${a.coin}: size ${a.size} is below one lot`);
        const { greater, less } = phxProtectiveLeg(kind, long, t);   // the closing side (a.isBuy) is the opposite of the position: !long
        const before = (await readSnap()).conds.map(condId);
        const native = (await builderFeeProblem()) !== null;      // protection never waits for a fee: while it is wrong the stop / take profit goes out native
        const ixs = await ix.positionConditional({ authority: trader, positionAuthority: mark.address, payer: payer.address, symbol: m.symbol, greater, less, sizeBaseLots: lots, ...(native ? { native: true } : {}) });
        // remembered as pending BEFORE it is sent, and stored (awaited): a crash or a lost answer after the send can never lose it, the next
        // state read that shows it adopts it as Mark's (no second stop, no orphan). Removed again only on a refusal that guarantees nothing was sent.
        const entry: PhxPending = { symbol: m.symbol, kind, ticks: String(t), before: [...before], callId: ctx?.callId ?? 0, atMs: nowMs(), leg: greater ? "gt" : "lt", askPx: px };
        const drop = async () => { const k = pending.indexOf(entry); if (k >= 0) { pending.splice(k, 1); await pendingChanged().catch(() => undefined); } };
        pending.push(entry);
        try { await pendingChanged(); }
        catch (e) { pending.splice(pending.indexOf(entry), 1); throw no(`${a.type} ${a.coin}: not sent, it could not be stored first (${String((e as Error)?.message ?? e).slice(0, 80)})`); }
        let sig: string;
        try { sig = await send(ixs, native ? "native" : "any", !sent); }
        catch (e) { if (e instanceof PhxRefusal) await drop(); throw e; }       // anything else (the send itself failed): it may be on chain, it stays pending
        sent = true;
        let found = false;
        for (let i = 0; i < 5 && !found; i++) {
          if (i && settle > 0) await new Promise((r) => setTimeout(r, settle));
          try { await readSnap(); } catch { continue; }          // readSnap adopts it when it shows up
          found = !pending.includes(entry);
        }
        log.push(`${kind === "sl" ? "stop" : "take profit"} ${a.coin} @${fromTicks(t, m)}: sent ${sig}${found ? "" : " (not visible yet)"}`);
      } else if (a.type === "cancel") {
        const realId = realByLocal.get(a.oid);
        if (!realId) throw refuse(`cancel ${a.coin} #${a.oid}: unknown order`);
        if (!oids.has(realId)) throw refuse(`cancel ${a.coin} #${a.oid}: not Mark's order, never touched`);
        if (realId.startsWith("cond:")) await readSnap();         // decide on a fresh read: a cancel goes by slot index, the slot must still hold exactly Mark's order
        const e = reg.get(realId);
        if (!oids.has(realId) || !e) throw refuse(`cancel ${a.coin} #${a.oid}: no longer Mark's order, never touched`);
        if (realId.startsWith("cond:") && e.seen === "other") throw refuse(`cancel ${a.coin} #${a.oid}: the order in Mark's slot reads differently (protection only), never touched`);
        if (realId.startsWith("cond:") && e.absentReads > 0) {
          // not visible right now: its slot may hold someone else's order, so nothing is sent. If it shows up again it is cancelled then (sweepOrphans).
          if (!e.cancelRequested) { e.cancelRequested = true; await regChanged(); }
          log.push(`cancel ${a.coin} #${a.oid}: not visible right now, will be cancelled when it shows up again`);
          continue;
        }
        const parts = realId.split(":");
        const [kind, symbol, id] = parts;
        const extra = kind === "lim" ? parts[3] : undefined;
        let ixs: Instruction[];
        if (kind === "cond") {
          // the slot index is read from Phoenix's id (c{sl|tp}-{assetId}-{index}-{gt|lt}); its kind must be the kind Mark registered. Anything else: refused.
          const cid = parsePhxCondId(id);
          if (!cid || cid.kind !== parts[3]) throw refuse(`cancel ${a.coin} #${a.oid}: conditional order id ${String(id).slice(0, 24)} not understood`);
          // defence in depth: the id's asset must be this market's (when the market says it), its leg the one Mark placed (when stored)
          const mk = markets.get(symbol);
          if (mk?.assetId !== undefined && cid.assetId !== mk.assetId) throw refuse(`cancel ${a.coin} #${a.oid}: conditional order id ${String(id).slice(0, 24)} names another market, never touched`);
          if (e.leg && cid.leg !== e.leg) throw refuse(`cancel ${a.coin} #${a.oid}: conditional order id ${String(id).slice(0, 24)} has another trigger direction than Mark's, never touched`);
          ixs = await ix.cancelConditional({ authority: trader, positionAuthority: mark.address, symbol, conditionalOrderIndex: cid.index, leg: cid.leg });   // only Mark's own leg
        } else if (kind === "lim" && /^\d+$/.test(extra ?? "")) {
          ixs = await ix.cancelLimit({ authority: trader, positionAuthority: mark.address, symbol, orderSequenceNumber: id, priceTicks: BigInt(extra!) });
        } else throw refuse(`cancel ${a.coin} #${a.oid}: order kind not supported`);
        const sig = await send(ixs, "native", !sent); sent = true;           // a cancel is a plain Phoenix instruction: no fee, never Flight
        await forget(realId);                                    // Mark's own cancel, confirmed: the id is no longer Mark's (the slot can be reused)
        if (kind === "cond") await stillThere(realId, symbol);
        log.push(`cancel ${a.coin} #${a.oid}: sent ${sig}`);
      }
    }
    return log;
  };

  return {
    trader, markKey: mark.address, feePayer: payer.address, oids, nowMs,
    realIdOf: (oid) => realByLocal.get(oid),
    callOf: (oid) => { const r = realByLocal.get(oid); return r === undefined ? undefined : reg.get(r)?.callId; },
    sweepOrphans: async () => {
      const v = await readSnap();
      const lines: string[] = [];
      for (const [r, row] of v.claimed) {
        if (!reg.get(r)?.cancelRequested) continue;
        let out: string[];
        try { out = await apply([{ type: "cancel", coin: row.symbol, oid: localOf(r) }]); }
        catch (e) { if (!isPhxCancelRefusal(e)) throw e; continue; }   // refused for that ONE order (it stays waiting): the others are still swept
        if (!oids.has(r)) lines.push(...out);                     // only a cancel that went out counts (deferred again = still waiting)
      }
      return lines;
    },
    cancelsWaiting: () => [...reg.values()].filter((e) => e.cancelRequested && oids.has(e.realId)).map((e) => e.realId.split(":")[1]),
    dispose: () => real?.dispose(),
    balanceUsd: async () => {
      const s = await readSnap();
      return Math.round(Math.max(0, s.effectiveUsd === undefined ? s.collateralUsd : Math.min(s.collateralUsd, s.effectiveUsd)) * 100) / 100;   // never bigger than the real margin
    },
    state: async (coin) => {
      const s = await readSnap();
      const p = s.positions.get(coin.toUpperCase());
      const position: Position = p ? { coin: coin.toUpperCase(), szi: p.units } : null;
      const values = [...s.positions.values()];
      const totalNotionalUsd = values.every((v) => v.valueUsd !== undefined) ? values.reduce((a, v) => a + (v.valueUsd ?? 0), 0) : undefined;
      return { position, orders: ordersOf(s), openPositions: values.length, ...(totalNotionalUsd !== undefined ? { totalNotionalUsd } : {}) };
    },
    mid: async (coin) => {
      const m = market(coin);
      if (!m) return undefined;
      const v = Number(await http.mid(m.symbol));
      return Number.isFinite(v) && v > 0 ? v : undefined;
    },
    szDecimals: (coin) => { const m = market(coin); return m ? szDecimalsOf(m) : undefined; },
    apply,
    // `recover` changes nothing here: the tag sits on the order itself and is read from the history, so an entry whose answer was lost is still found
    markNet: async (callId, sinceMs) => (await markPart(callId, sinceMs)).net,
    markPart,
    dayPnlUsd,
    checkAuthority,
    builderFeeProblem,
    ordersLastHour: async () => {
      const since = nowMs() - 3_600_000;
      return parsePhxHistory(await http.orderHistory(trader, since)).filter((r) => !(r.ts < since)).length;   // unreadable time counts (never undercounts)
    },
  };
}

export type PhxFlattenResult = { flat: boolean; didSomething: boolean; text: string };

/**
 * Closes ONLY what Mark opened for this customer on Phoenix (same contract as flattenMarkParts in lib/hlexec-io.ts): per call, min(position, Mark's
 * part from the tagged fills), tagged with that call, then Mark's own leftover orders on that coin. The customer's own size and orders are never touched.
 * If Mark's part cannot be measured nothing is closed (the stop stays). `flat` = Mark's part is gone AND none of his orders there is left: a cancel
 * that was refused for an order, or that still waits for an order that is not visible, is NOT flat (never delete Mark's key or registry on it).
 * Errors that are no cancel refusal (revoked, fee payer low, RPC failure) are thrown.
 */
export async function flattenPhx(port: PhxPort, entered: Record<string, number>, onlyCoin?: string, opts: { settleMs?: number; sinceMs?: (callId: number) => number | undefined } = {}): Promise<PhxFlattenResult> {
  const settle = opts.settleMs ?? 700;
  const lines: string[] = [];
  let flat = true, did = false;
  // orphan safety net first: an order of Mark's he wanted gone while it was not visible, and that is back, is removed whatever the calls say
  try { const swept = await port.sweepOrphans(); if (swept.length) { did = true; lines.push(`removed ${swept.length} leftover order(s) of Mark's`); } }
  catch { flat = false; lines.push("could not check for leftover orders of Mark's"); }
  const ids = Object.entries(entered ?? {}).filter(([k, v]) => Number(k) > 0 && Number(v) >= 0).map(([k]) => Number(k));      // negative keys are bookkeeping flags, -1 = Mark's trade is over
  const only = onlyCoin?.toUpperCase();
  const waiting = () => port.cancelsWaiting().filter((c) => !only || c === only);     // cancels of Mark's that still wait for their order to show up again
  const waitLine = (coin: string, n: number) => `${coin}: ${n} order(s) of Mark's not visible right now, cancelled when they show up again`;
  const told = new Set<string>();
  if (!ids.length && !lines.length && !waiting().length) return { flat: true, didSomething: false, text: "Mark had no open trade for you" };
  for (const id of ids) {
    const since = opts.sinceMs?.(id) ?? port.nowMs() - 90 * 86_400_000;
    let part: PhxMarkPart;
    try { part = await port.markPart(id, since); } catch { flat = false; lines.push(`call #${id}: could not tell which part is Mark's, nothing closed`); continue; }
    if (!part.coin) continue;                                                     // Mark never filled anything for this call
    const coin = part.coin;
    if (onlyCoin && coin !== onlyCoin.toUpperCase()) continue;
    if (part.net > EPS) {
      const st = await port.state(coin);
      if (st.position && part.dir !== undefined && Math.sign(st.position.szi) !== part.dir) {
        flat = false;
        lines.push(`${coin}: the position is on the other side than Mark's trade (the customer's own now), nothing closed: please check it`);
        continue;
      }
      const size = Math.min(st.position ? Math.abs(st.position.szi) : 0, part.net);
      if (size > EPS && st.position) {
        const px = await port.mid(coin);
        if (!px) { flat = false; lines.push(`${coin}: no price, please close it by hand`); continue; }
        const szi = st.position.szi;
        await port.apply([{ type: "close", coin, isBuy: szi < 0, size, limitPx: px * (szi > 0 ? 0.97 : 1.03) }], { callId: id }).catch((e) => { lines.push(`${coin}: close failed (${String((e as Error)?.message ?? e).slice(0, 80)})`); });
        did = true;
        if (settle) await new Promise((r) => setTimeout(r, settle));
      }
      let left: number;
      try { left = (await port.markPart(id, since)).net; } catch { flat = false; lines.push(`${coin}: could not confirm the close`); continue; }
      if (left > EPS) { flat = false; lines.push(`${coin}: Mark's part is still open`); continue; }      // his stop stays: it still protects it
    }
    const st2 = await port.state(coin);
    let left = false;                                                             // an order of Mark's is still on this coin
    for (const o of st2.orders) {
      if (o.mark !== true || o.coin.toUpperCase() !== coin) continue;
      const c = port.callOf(o.oid);
      if (c !== undefined && c !== 0 && c !== id) continue;                       // another call's order: not this one's to remove
      try { await port.apply([{ type: "cancel", coin, oid: o.oid }], { callId: id }); }
      catch (e) {
        if (!isPhxCancelRefusal(e)) throw e;                                      // revoked, fee payer low, RPC failure: not a refusal, the caller must see it
        left = true;
        lines.push(`${coin}: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
        continue;
      }
      const realId = port.realIdOf(o.oid);
      if (realId === undefined || !port.oids.has(realId)) did = true;             // the cancel went out (a deferred one leaves the id Mark's)
    }
    const w = waiting().filter((x) => x === coin).length;
    if (w) { left = true; if (!told.has(coin)) { told.add(coin); lines.push(waitLine(coin, w)); } }
    if (left) { flat = false; continue; }                                         // never "closed" while an order of Mark's is left there
    lines.push(`${coin}: Mark's part closed`);
  }
  // a waiting cancel on a coin no open call covers (Mark's trade there is already over): still not flat
  const rest = waiting().filter((c) => !told.has(c));
  for (const coin of new Set(rest)) { flat = false; lines.push(waitLine(coin, rest.filter((c) => c === coin).length)); }
  return { flat, didSomething: did, text: lines.join("; ") || "nothing to close" };
}

// ---------- reading the order history page by page ----------

/** Rows per orders_v2 page (the API's maximum, required). */
export const PHX_HISTORY_PAGE = 1000;
/** Hard cap on pages per read: more than this many rows since `sinceMs` is refused (typed error), never decided on a cut-off history. */
export const PHX_HISTORY_MAX_PAGES = 20;
/** Paging stops only when the oldest row of a page is older than sinceMs by this much (a row's createdAt was seen up to ~9 min after its sort time). */
const HISTORY_STOP_MARGIN_MS = 3_600_000;
export class PhxHistoryTooLongError extends Error {
  readonly pages: number;
  constructor(pages: number) { super(`Phoenix order history too long to read completely (more than ${pages} pages of ${PHX_HISTORY_PAGE} rows since the start)`); this.name = "PhxHistoryTooLongError"; this.pages = pages; }
}
/** The time a row's sort key carries (orders_v2 sorts newest first by it: "ohp1:<microseconds>:<slot>:..."), ms. NaN when not readable. */
const sortKeyMs = (r: unknown): number => {
  const m = isObj(r) && typeof r.sortKey === "string" ? /^[a-z0-9]+:(\d{13,17}):/i.exec(r.sortKey) : null;
  return m ? Number(m[1]) / 1000 : NaN;
};
/** The newest time a row carries: placement (createdAt), sort key (its last event) or its last fill. A resting order placed long ago that filled later is recent. */
const rowNewestMs = (r: unknown): number => {
  if (!isObj(r)) return NaN;
  const cos = isObj(r.currentOrderState) ? r.currentOrderState : undefined;
  const ts = [Date.parse(String(r.createdAt ?? "")), sortKeyMs(r), cos && typeof cos.lastFillAt === "string" ? Date.parse(cos.lastFillAt) : NaN].filter((t) => Number.isFinite(t));
  return ts.length ? Math.max(...ts) : NaN;
};
/** A history row's identity: its order key (slot, slotIndex, instructionIndex, eventIndex) as text, or undefined when not all are integers. */
const historyRowKey = (r: unknown): string | undefined => {
  if (!isObj(r)) return undefined;
  const k = [r.slot, r.slotIndex, r.instructionIndex, r.eventIndex];
  return k.every((v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0) ? k.join(":") : undefined;
};
/**
 * The order history since `sinceMs`, page after page (each page { data, hasMore, nextCursor }, newest first by sort key). Stops after the first page
 * whose oldest row (by sort key) lies more than an hour before sinceMs, then drops every row whose newest time is before sinceMs (a row without a
 * readable time is kept). A page that is not newest first never stops the read early. More than `maxPages` pages: PhxHistoryTooLongError.
 */
export async function readPhxOrderHistory(fetchPage: (cursor?: string) => Promise<unknown>, sinceMs: number, maxPages = PHX_HISTORY_MAX_PAGES): Promise<unknown[]> {
  const out: unknown[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const r = await fetchPage(cursor);
    if (!isObj(r) || !Array.isArray(r.data)) throw new Error("Phoenix order history page unreadable");
    const rows = r.data;
    out.push(...rows);
    const keys = rows.map(sortKeyMs);
    const newestFirst = keys.every((k, i) => Number.isFinite(k) && (i === 0 || k <= keys[i - 1]!));
    const done = !r.hasMore || typeof r.nextCursor !== "string" || !r.nextCursor;
    if (done || (newestFirst && keys.length > 0 && keys[keys.length - 1]! + HISTORY_STOP_MARGIN_MS < sinceMs)) {
      // The paging race: a row that gets a new fill WHILE later pages are read moves to the top (its sortKey changes), so the cursor walking
      // older never meets it again and that read would miss it. Reading page 1 once more at the end and merging by the row's order key
      // (slot, slotIndex, instructionIndex, eventIndex, which do not change) closes that gap; the fresher copy wins, nothing is counted twice.
      // A row without a readable order key is never merged (the history readers refuse or skip such rows anyway).
      let all = out;
      if (page > 0) {
        const again = await fetchPage(undefined);
        if (!isObj(again) || !Array.isArray(again.data)) throw new Error("Phoenix order history page unreadable");
        all = [...again.data, ...out];
      }
      const seen = new Set<string>();
      return all.filter((x) => {
        const k = historyRowKey(x);
        if (k !== undefined) { if (seen.has(k)) return false; seen.add(k); }
        const t = rowNewestMs(x);
        return !(t < sinceMs);
      });
    }
    cursor = r.nextCursor as string;
  }
  throw new PhxHistoryTooLongError(maxPages);
}

// ---------- the conditional-orders account (pure parts, tested) ----------

/**
 * The ONE trigger leg of Mark's stop ("sl") or take profit ("tp") for a position (long = the position is long; its closing side sells).
 * A long's stop triggers below (LessThan), its take profit above (GreaterThan); a short's the other way round. The leg goes into `greater`
 * or `less` by its trigger direction, and `leg` is the side Mark later cancels ("gt" / "lt"). Exported so scripts/phoenix-proof.ts proves
 * exactly this mapping on chain.
 */
export function phxProtectiveLeg(kind: "sl" | "tp", long: boolean, t: bigint): { greater: TriggerOrderParamsInput | null; less: TriggerOrderParamsInput | null; leg: "gt" | "lt" } {
  const tradeSide = long ? Side.Ask : Side.Bid;
  const leg: TriggerOrderParamsInput = kind === "sl"
    ? { triggerDirection: long ? Direction.LessThan : Direction.GreaterThan, tradeSide, orderKind: StopLossOrderKind.IOC, triggerPrice: ticks(t), slippageBps: PHX_STOP_SLIPPAGE_BPS }
    : { triggerDirection: long ? Direction.GreaterThan : Direction.LessThan, tradeSide, orderKind: StopLossOrderKind.Limit, triggerPrice: ticks(t), executionPrice: ticks(t) };
  const greater = leg.triggerDirection === Direction.GreaterThan ? leg : null;
  return { greater, less: greater ? null : leg, leg: greater ? "gt" : "lt" };
}

/** The capacity Phoenix creates a conditional-orders account with (SDK default of buildCreateConditionalOrdersAccount). */
export const PHX_COND_CAPACITY_NEW = 32;
/** Free slots: index 0 is never used (cancel takes 1..191), every active order takes one. */
export const phxCondSlotsFreeOf = (c: { capacity: number; activeOrderIndices: readonly number[] }): number => Math.max(0, c.capacity - 1 - c.activeOrderIndices.length);
/**
 * Whether the customer's conditional-orders account exists, read at commitment "confirmed" (a default "finalized" read lags ~13 s behind an account
 * Mark just created, and a second create would fail the stop). An account created by a transaction of this port that went through is remembered.
 */
export function phxCondAccountProbe(getInfo: (addr: string, cfg: { encoding: "base64"; commitment: "confirmed" }) => Promise<{ value: unknown }>) {
  const known = new Set<string>();
  return {
    exists: async (addr: string): Promise<boolean> => {
      if (known.has(addr)) return true;
      const ok = !!(await getInfo(addr, { encoding: "base64", commitment: "confirmed" })).value;
      if (ok) known.add(addr);
      return ok;
    },
    created: (addr: string) => { known.add(addr); },
  };
}

// ---------- the real network side (never used by the tests) ----------

const A = (s: string) => s as never;   // the SDK uses branded address types

export function realPhx(o: { apiUrl: string; rpcUrl: string; flight: { builderAuthority: string } }): { http: PhxHttp; rpc: PhxRpc; ixs: PhxIxBuilder; dispose(): void } {
  const client = createPhoenixClient({ apiUrl: o.apiUrl, rpcUrl: o.rpcUrl, exchangeMetadata: { stream: false }, flight: { builderAuthority: A(o.flight.builderAuthority) } });
  // the same client WITHOUT Flight: its order builders return plain Phoenix instructions (no builder fee). Only for exits while the registered
  // builder fee is wrong (see connectPhx). Created on first use.
  let nativeClient: ReturnType<typeof createPhoenixClient> | undefined;
  const nat = () => (nativeClient ??= createPhoenixClient({ apiUrl: o.apiUrl, rpcUrl: o.rpcUrl, exchangeMetadata: { stream: false } }));
  const kit = createSolanaRpc(o.rpcUrl);
  const condProbe = phxCondAccountProbe((a, cfg) => kit.getAccountInfo(address(a), cfg).send());
  /** create-account instructions built here, by the account they create: remembered as existing once a send with them went through */
  const creating = new WeakMap<object, string>();
  const traderPda = async (authority: string) => String(await client.pda.getTraderAddress({ authority: A(authority), traderPdaIndex: 0, subaccountIndex: 0 }));
  const condAccount = async (authority: string) => client.pda.getConditionalOrdersAddress({ traderAccount: A(await traderPda(authority)) });
  const symbolOf = async (s: string) => {
    const snap = await client.exchange.ready();
    const names = snap.markets.map((m: { symbol: string }) => m.symbol);
    const w = s.trim().toLowerCase();
    const hit = names.find((n: string) => n.toLowerCase() === w) ?? names.find((n: string) => n.toLowerCase() === `${w}-perp`);
    if (!hit) throw new Error(`unknown Phoenix market ${s}`);
    return hit;
  };
  const api = client.api as any;

  const http: PhxHttp = {
    traderState: (a) => api.traders().getTraderStateSnapshot(a, { traderPdaIndex: 0 }),
    markets: () => api.markets().getMarkets(),
    mid: async (s) => { const r = await api.markets().getLatestMarketStats(await symbolOf(s)); const v = Number(r?.mark_price); return Number.isFinite(v) && v > 0 ? v : undefined; },
    // orders_v2 has no time filter (start_time is ignored by the server): page through it newest first and stop once a page reaches back past sinceMs
    orderHistory: async (a, sinceMs) => {
      const trader = await traderPda(a);
      return readPhxOrderHistory((cursor) => api.orders().getTraderOrderHistoryV2(trader, { limit: PHX_HISTORY_PAGE, ...(cursor ? { cursor } : {}) }), sinceMs);
    },
    collateralHistory: async (a, sinceMs) => {
      // GET /v1/trader/{authority}/collateral-history, page after page. Assumed newest first: stop once a page reaches back to `sinceMs`.
      // If a page is not newest first, read on until the end (never decide on a cut-off history).
      const out: unknown[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const r = await api.collateral().getTraderCollateralHistory(a, { pdaIndex: 0, limit: 1000, ...(cursor ? { nextCursor: cursor } : {}) });
        const rows: any[] = Array.isArray(r?.data) ? r.data : [];
        if (!Array.isArray(r?.data)) throw new Error("Phoenix collateral history unreadable");
        out.push(...rows);
        const ts = rows.map((x) => { const t = Number(x?.timestamp); return t < 1e12 ? t * 1000 : t; });
        const newestFirst = ts.every((t, i) => i === 0 || t <= ts[i - 1]!);
        if (!r?.hasMore || !r?.nextCursor) return out;
        if (newestFirst && ts.length && ts[ts.length - 1]! <= sinceMs) return out;
        cursor = r.nextCursor;
      }
      throw new Error("Phoenix collateral history too long to read completely");
    },
  };

  const rpc: PhxRpc = {
    send: async (ixs, signers) => {
      const feePayer = signers[0];
      const { value: bh } = await kit.getLatestBlockhash({ commitment: "confirmed" }).send();
      const tx = compileTransaction(pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(feePayer.address, m), (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m), (m) => appendTransactionMessageInstructions(ixs, m)));
      const required = Object.keys(tx.signatures);
      const missing = required.filter((a) => !signers.some((s) => s.address === a));
      if (missing.length) throw new Error(`transaction needs signers Mark does not hold: ${missing.join(", ")}`);
      const signed = await signTransaction(signers.filter((s) => required.includes(s.address)).map((s) => s.keyPair), tx);
      const sig = getSignatureFromTransaction(signed);
      await kit.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", preflightCommitment: "confirmed" }).send();
      await waitConfirmed(async (s) => (await kit.getSignatureStatuses([s as never]).send()).value[0] as never, sig);     // at most ~20 s
      for (const i of ixs) { const c = creating.get(i); if (c) condProbe.created(c); }
      return sig;
    },
    solBalance: async (a) => Number((await kit.getBalance(address(a), { commitment: "confirmed" }).send()).value) / 1e9,
    positionAuthorityOf: async (t) => {
      const r = await kit.getAccountInfo(address(await traderPda(t)), { encoding: "base64", commitment: "confirmed" }).send();
      if (!r.value) return undefined;
      const bytes = getBase64Encoder().encode((r.value.data as unknown as [string, string])[0]);
      return String(getTraderDecoder().decode(bytes).positionAuthority);
    },
    builderFeeBps: async (b) => {
      // read-only: the Flight BuilderState PDA of this builder authority (public address only, no key)
      const pda = String(await flight.getFlightBuilderStateAddress(A(b)));
      const r = await kit.getAccountInfo(address(pda), { encoding: "base64", commitment: "confirmed" }).send();
      if (!r.value) return undefined;
      return phxBuilderFeeOf(new Uint8Array(getBase64Encoder().encode((r.value.data as unknown as [string, string])[0])), String(r.value.owner), b);
    },
    condSlotsFree: async (t) => {
      const r = await kit.getAccountInfo(address(String(await condAccount(t))), { encoding: "base64", commitment: "confirmed" }).send();
      if (!r.value) return PHX_COND_CAPACITY_NEW - 1;                     // created with the stop: its capacity minus index 0
      try { const c = getConditionalOrderCollectionDecoder().decode(new Uint8Array(getBase64Encoder().encode((r.value.data as unknown as [string, string])[0]))); return phxCondSlotsFreeOf({ capacity: c.header.capacity, activeOrderIndices: c.activeOrderIndices }); }
      catch { return undefined; }
    },
  };

  const ixs: PhxIxBuilder = {
    marketOrder: async (p) => [await (p.native ? nat() : client).ixs.placeMarketOrder({
      authority: A(p.authority), positionAuthority: A(p.positionAuthority), symbol: A(await symbolOf(p.symbol)),
      orderPacket: {
        side: p.side, priceInTicks: ticks(p.priceLimitTicks), numBaseLots: baseLots(p.numBaseLots), numQuoteLots: null,
        minBaseLotsToFill: baseLots(1n), minQuoteLotsToFill: quoteLots(1n),               // a partial fill is accepted (as on Hyperliquid); mirrorOnce reads what filled
        selfTradeBehavior: SelfTradeBehavior.Abort,                                        // never cancels the customer's own resting orders
        matchLimit: null, clientOrderId: p.clientOrderId, lastValidSlot: null,
        orderFlags: p.reduceOnly ? OrderFlags.ReduceOnly : OrderFlags.None, cancelExisting: false,
      },
    }) as unknown as Instruction],
    positionConditional: async (p) => {
      const out: Instruction[] = [];
      const cond = String(await condAccount(p.authority));
      if (!(await condProbe.exists(cond))) {
        const create = await client.ixs.buildCreateConditionalOrdersAccount({ authority: A(p.authority), positionAuthority: A(p.positionAuthority), payer: A(p.payer), capacity: PHX_COND_CAPACITY_NEW }) as unknown as Instruction;
        creating.set(create, cond);
        out.push(create);
      }
      out.push(await (p.native ? nat() : client).ixs.buildPlacePositionConditionalOrder({
        authority: A(p.authority), positionAuthority: A(p.positionAuthority), payer: A(p.payer), symbol: A(await symbolOf(p.symbol)),
        greaterTriggerOrder: p.greater, lessTriggerOrder: p.less, sizeBaseLots: baseLots(p.sizeBaseLots),
      }) as unknown as Instruction);
      return out;
    },
    cancelLimit: async (p) => [await client.ixs.buildCancelOrdersById({
      authority: A(p.authority), positionAuthority: A(p.positionAuthority), symbol: A(await symbolOf(p.symbol)),
      orders: [{ priceInTicks: p.priceTicks, orderSequenceNumber: p.orderSequenceNumber }],
    }) as unknown as Instruction],
    cancelConditional: async (p) => {
      const symbol = await symbolOf(p.symbol);
      const ctx = client.exchange.instructionContext(symbol);
      if (!ctx) throw new Error(`unknown Phoenix market ${p.symbol}`);
      const programAddress = client.pda.getProgramAddress();
      const traderAccount = await traderPda(p.authority);
      return [buildCancelConditionalOrderIx({
        programAddress, logAuthorityAddress: await client.pda.getLogAuthorityAddress(), globalConfigurationAddress: await client.pda.getGlobalConfigurationAddress(),
        traderAccount: A(traderAccount), traderWallet: A(p.positionAuthority), orderbook: A(String(ctx.market.marketPubkey)),
        traderConditionalOrders: await condAccount(p.authority), conditionalOrderIndex: p.conditionalOrderIndex as never,
        // ONLY Mark's leg. Phoenix stores an order's greater trigger first and its less trigger second (rise 0.8.2 ConditionalOrderCollection
        // codec.ts reads greaterTriggerOrder, then lessTriggerOrder; PlacePositionConditionalOrder encodes them in that order), so first = gt.
        disableFirst: p.leg === "gt", disableSecond: p.leg === "lt",
      }) as unknown as Instruction];
    },
  };
  return { http, rpc, ixs, dispose: () => { try { client.dispose(); } catch { /* ignore */ } try { nativeClient?.dispose(); } catch { /* ignore */ } } };
}
