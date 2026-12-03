/**
 * The customer's own Solana transactions for "Follow Mark" on Phoenix (deposit, delegate, revoke, withdraw) and Mark's onboarding of a new
 * Phoenix trader account. What is built here and who signs it:
 *
 *  - deposit / delegate / revoke / withdraw: UNSIGNED, the customer's wallet is the fee payer and the ONLY signer. The server never signs them
 *    (packCustomerTxs refuses any transaction that would need another signature). The wallet signs and sends them itself.
 *  - onboarding (register / activate the customer's Phoenix trader account through Phoenix's PUBLIC onboarding API, the path the proof run
 *    of 29.11.2026 used): Phoenix builds it with Mark's fee payer as payer, Mark's fee payer signs it partially, Phoenix's own onboarder
 *    (traderOnboarder) co-signs and sends it. The customer does not sign it (phxOnboardingFrom refuses any answer where he would).
 *  - customer-paid onboarding (owner 02.12.2026, "creation fees are paid by the user"): the same Phoenix answer, but with the CUSTOMER's wallet as
 *    fee payer. His wallet only signs (signTransaction, never send: Phoenix must co-sign first); the signed copy must be byte for byte the built
 *    message, else it is refused before Phoenix sees it (wallets that add their own instructions: the page falls back to the payment).
 *
 * Pure helpers (amounts, compile, measure, pack) need no network. The network side sits behind PhxTxBuilder; tests use fakes.
 * The real builder (realPhxTx) wraps @ellipsis-labs/rise the same way scripts/phoenix-proof.ts does.
 */
import { createPhoenixClient, getTraderDecoder, hasReferralActivationCapabilities, USDC_MINT_ADDRESS } from "@ellipsis-labs/rise";
import {
  AccountRole, address, appendTransactionMessageInstructions, compileTransaction, createSolanaRpc, createTransactionMessage, getBase64EncodedWireTransaction,
  getBase58Decoder, getBase64Encoder, getPublicKeyFromAddress, getSignatureFromTransaction, getTransactionDecoder, getTransactionSize, partiallySignTransaction,
  pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, verifySignature, type Instruction, type KeyPairSigner, type SignatureBytes,
} from "@solana/kit";
import { phxEquityUsd } from "./phxexec-io.js";
import { budgetOf } from "./exec.js";
import { RULES } from "./challenge.js";
import { waitConfirmed, type SigStatus } from "./phx-send.js";

/** USDC has 6 decimals: 1 USDC = 1_000_000 base units. Amounts are bigint base units everywhere past the input. */
export const USDC_DECIMALS = 6;
const USDC = 10n ** BigInt(USDC_DECIMALS);
/**
 * The smallest deposit Mark accepts for a new Phoenix follower (USDC). Owner 01.12.2026: 20 again (10 from 29.11.). Mark puts 20 % of the money he
 * may use into one trade, at 5x an entry of the size of that money. His entries are rounded down to Phoenix's lot size and skipped under 10 USD
 * (smallest lots on 29.11.2026: 0.0001 BTC ≈ 6.1 USD, 0.01 BNB ≈ 5.6 USD, 0.01 ZEC ≈ 7.5 USD), so 10 USDC left no room at all.
 */
export const PHX_MIN_DEPOSIT_USDC = 20;
/** The smallest planned entry (USD) a customer's settings may lead to: Mark's 10 USD minimum plus 1 USD of room for the rounding. */
export const PHX_MIN_PLANNED_ORDER_USD = 11;
/** The least money Mark must be allowed to use (balance x share) at this leverage, in USDC, rounded up to cents. */
export const phxMinUsedUsdc = (leverage: number): number => Math.ceil((PHX_MIN_PLANNED_ORDER_USD / (RULES.marginFrac * leverage)) * 100 - 1e-6) / 100;
/** null = these settings can lead to a trade; else the refusal for the customer. The page shows the same sentence (PT.tooSmall). */
export function phxTooSmall(balanceUsd: number, sharePct: number, leverage: number): string | null {
  const min = phxMinUsedUsdc(leverage), used = budgetOf(balanceUsd, sharePct);
  if (used >= min - 1e-9) return null;
  return `Mark would never trade with these settings: at ${leverage}x he needs at least ${min} USDC to work with, these settings give him ${Math.floor(used * 100 + 1e-6) / 100} USDC. Raise the share or deposit more.`;
}
/** Solana's packet limit for one transaction (legacy and v0): 1232 bytes on the wire, signatures included. */
export const SOLANA_TX_MAX_BYTES = 1232;

export type Blockhash = { blockhash: string; lastValidBlockHeight: bigint };

/**
 * A USDC amount from the page (a number or a decimal text with at most 6 decimals) as base units. undefined for anything else: negative,
 * not finite, exponent notation, more than 6 decimals, empty. 0 is returned as 0n (the caller decides whether 0 is allowed).
 */
export function usdcBaseUnits(x: unknown): bigint | undefined {
  if (typeof x === "number" && !Number.isFinite(x)) return undefined;
  const s = typeof x === "number" ? String(x) : typeof x === "string" ? x.trim() : "";
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) return undefined;
  return BigInt(m[1]!) * USDC + BigInt((m[2] ?? "").padEnd(USDC_DECIMALS, "0"));
}
/** Base units as a USDC text ("25.5"), exact (no float). */
export function usdcText(base: bigint): string {
  const neg = base < 0n, a = neg ? -base : base;
  const frac = (a % USDC).toString().padStart(USDC_DECIMALS, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${a / USDC}${frac ? `.${frac}` : ""}`;
}

/** Pure: a v0 transaction for `feePayer`, unsigned (every signature slot empty). */
export function compileUnsigned(feePayer: string, ixs: Instruction[], bh: Blockhash) {
  return compileTransaction(pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(feePayer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: bh.blockhash as never, lastValidBlockHeight: bh.lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  ));
}
type Compiled = ReturnType<typeof compileUnsigned>;
/** The real size on the wire (signature slots included), measured on the compiled transaction, never estimated. */
export const txBytes = (tx: Compiled): number => getTransactionSize(tx);
/** The signer addresses a compiled transaction requires (fee payer first). */
export const requiredSigners = (tx: Compiled): string[] => Object.keys(tx.signatures);
export const txBase64 = (tx: Compiled): string => getBase64EncodedWireTransaction(tx);
export const base64Bytes = (b64: string): number => getBase64Encoder().encode(b64).length;

export type CustomerTxs = { txs: string[]; kinds: string[]; bytes: number[] };

/**
 * The customer's transactions for the given steps (in order). One transaction if all of them fit into 1232 bytes, otherwise one per step in the
 * same order (deposit first, then delegate). A step that does not fit even alone throws. Every transaction must need exactly ONE signature, the
 * customer's (who is also the fee payer): anything else throws, so the server can never hand the customer something signed for, or by, anybody else.
 */
export function packCustomerTxs(owner: string, steps: { kind: string; ixs: Instruction[] }[], bh: Blockhash): CustomerTxs {
  if (!steps.length) throw new Error("nothing to sign");
  const check = (tx: Compiled, what: string) => {
    const req = requiredSigners(tx);
    if (req.length !== 1 || req[0] !== owner) throw new Error(`${what}: the transaction would need other signers than the customer (${req.join(", ")})`);
    if (Object.values(tx.signatures).some((s) => s !== null)) throw new Error(`${what}: the transaction is already signed`);
    return tx;
  };
  const all = check(compileUnsigned(owner, steps.flatMap((s) => s.ixs), bh), steps.map((s) => s.kind).join("+"));
  if (txBytes(all) <= SOLANA_TX_MAX_BYTES) return { txs: [txBase64(all)], kinds: [steps.map((s) => s.kind).join("+")], bytes: [txBytes(all)] };
  if (steps.length === 1) throw new Error(`${steps[0]!.kind}: the transaction is ${txBytes(all)} bytes, more than Solana allows (${SOLANA_TX_MAX_BYTES})`);
  const out: CustomerTxs = { txs: [], kinds: [], bytes: [] };
  for (const s of steps) {
    const tx = check(compileUnsigned(owner, s.ixs, bh), s.kind);
    const n = txBytes(tx);
    if (n > SOLANA_TX_MAX_BYTES) throw new Error(`${s.kind}: the transaction is ${n} bytes, more than Solana allows (${SOLANA_TX_MAX_BYTES})`);
    out.txs.push(txBase64(tx)); out.kinds.push(s.kind); out.bytes.push(n);
  }
  return out;
}

// ---------- onboarding through Phoenix's public API ----------

/** Thrown BEFORE anything was handed to Phoenix for sending: nothing was sent, nothing paid (the caller gives the day's budget back). */
export class PhxOnboardRefused extends Error {}
const refused = (why: string): never => { throw new PhxOnboardRefused(`Phoenix onboarding refused before sending: ${why}`); };
const isAddr = (x: unknown): x is string => { if (typeof x !== "string") return false; try { address(x); return true; } catch { return false; } };

/** What Phoenix's build-register-ixs answers (the SDK's BuildRegisterIxsResponse, only the fields used here). */
export type PhxRegisterAnswer = {
  instructions: { programId: string; keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: number[] }[];
  traderPda: string; traderOnboarder: string; txFeePayer: string; maxPositions: number; includeRegisterTrader: boolean;
};
/** The account size Mark's fee payer pays rent for: asked for and required in the answer (Phoenix's default, Flight used the same). */
export const PHX_ONBOARD_MAX_POSITIONS = 128;
/** Phoenix answered 2 instructions (register + activate); more than this is refused. */
const PHX_ONBOARD_MAX_IXS = 3;
export type PhxOnboarding = { ixs: Instruction[]; onboarder: string; includeRegisterTrader: boolean };

/**
 * Pure: checks a build-register-ixs answer for `owner` paid by `payer` and turns it into kit instructions. Refuses (PhxOnboardRefused) unless:
 * the fee payer is `payer`, the trader account is `owner`'s own (index 0 / 0), every instruction is Phoenix's, the ONLY signers are `payer` and
 * the returned onboarder (a separate address, neither payer nor customer), and the onboarder really signs. The customer never signs.
 * What the fee payer pays for is bounded: maxPositions must be PHX_ONBOARD_MAX_POSITIONS, at most PHX_ONBOARD_MAX_IXS instructions, and the
 * customer's wallet and trader account must both be named (Mark never pays for somebody else's account).
 */
export function phxOnboardingFrom(resp: PhxRegisterAnswer, want: { owner: string; payer: string; traderPda: string; phoenixProgram: string }): PhxOnboarding {
  if (resp?.txFeePayer !== want.payer) refused(`fee payer ${String(resp?.txFeePayer)} is not Mark's fee payer ${want.payer}`);
  if (resp.traderPda !== want.traderPda) refused(`trader account ${String(resp.traderPda)} is not the customer's own ${want.traderPda}`);
  const onboarder = resp.traderOnboarder;
  if (!isAddr(onboarder) || onboarder === want.payer || onboarder === want.owner) refused(`onboarder ${String(onboarder)} is not a separate address`);
  if (resp.maxPositions !== PHX_ONBOARD_MAX_POSITIONS) refused(`maxPositions ${String(resp.maxPositions)} is not ${PHX_ONBOARD_MAX_POSITIONS}`);
  if (!Array.isArray(resp.instructions) || !resp.instructions.length) refused("no instructions");
  if (resp.instructions.length > PHX_ONBOARD_MAX_IXS) refused(`${resp.instructions.length} instructions, at most ${PHX_ONBOARD_MAX_IXS}`);
  const ok = new Set([want.payer, onboarder]);
  let onboarderSigns = false;
  const ixs = resp.instructions.map((ix, n) => {
    if (ix?.programId !== want.phoenixProgram) refused(`instruction ${n} is for program ${String(ix?.programId)}, not Phoenix`);
    if (!Array.isArray(ix.keys)) refused(`instruction ${n} has no accounts`);
    const accounts = ix.keys.map((k) => {
      if (!isAddr(k?.pubkey)) refused(`instruction ${n} names an unreadable account`);
      if (k.isSigner && !ok.has(k.pubkey)) refused(`instruction ${n} wants a foreign signer ${k.pubkey} (only Mark's fee payer and Phoenix's onboarder may sign)`);
      if (k.isSigner && k.pubkey === onboarder) onboarderSigns = true;
      return { address: address(k.pubkey), role: k.isSigner ? (k.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : (k.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY) };
    });
    if (!Array.isArray(ix.data) || !ix.data.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) refused(`instruction ${n} data is not bytes`);
    return { programAddress: address(ix.programId), accounts, data: Uint8Array.from(ix.data) } as Instruction;
  });
  if (!onboarderSigns) refused(`the onboarder ${onboarder} signs no instruction: this is no onboarding`);
  const named = new Set(resp.instructions.flatMap((ix) => ix.keys.map((k) => k.pubkey)));
  if (!named.has(want.owner) || !named.has(want.traderPda)) refused("the instructions do not name the customer's wallet and trader account");
  return { ixs, onboarder, includeRegisterTrader: !!resp.includeRegisterTrader };
}

/** The network side of phxOnboard (the real one: Phoenix's API client and Mark's RPC; tests: fakes). */
export type PhxOnboardIo = {
  buildRegisterIxs(r: { traderAuthority: string; txFeePayer: string; maxPositions: number }): Promise<PhxRegisterAnswer>;
  sendRegisterIxs(r: { transaction: string; traderAuthority: string; txFeePayer: string; maxPositions: number }): Promise<{ signature: string }>;
  traderPda(owner: string): Promise<string>;
  phoenixProgram(): string;
  latestBlockhash(): Promise<Blockhash>;
  status(sig: string): Promise<SigStatus>;
};

/**
 * The onboarding the proof run used, with Mark's fee payer as payer: build -> check (phxOnboardingFrom) -> compile (fee payer = payer, NO compute
 * budget: Phoenix validates the transaction it co-signs) -> the message must need exactly {payer, onboarder} -> payer signs partially ->
 * send-register-ixs (Phoenix signs as onboarder and sends) -> Phoenix's signature must be ours -> wait for "confirmed".
 * Everything up to the send call throws PhxOnboardRefused (nothing was sent).
 */
export async function phxOnboard(io: PhxOnboardIo, p: { owner: string; payer: KeyPairSigner }, o: { sleep?: (ms: number) => Promise<void> } = {}): Promise<string> {
  const payer = p.payer.address as string;
  let transaction: string, own: string;
  try {
    const [traderPda, resp] = await Promise.all([io.traderPda(p.owner), io.buildRegisterIxs({ traderAuthority: p.owner, txFeePayer: payer, maxPositions: PHX_ONBOARD_MAX_POSITIONS })]);
    const ob = phxOnboardingFrom(resp, { owner: p.owner, payer, traderPda, phoenixProgram: io.phoenixProgram() });
    const tx = compileUnsigned(payer, ob.ixs, await io.latestBlockhash());
    const req = requiredSigners(tx);
    if (req.length !== 2 || !req.includes(payer) || !req.includes(ob.onboarder)) refused(`the message requires signers ${req.join(", ")}`);
    if (txBytes(tx) > SOLANA_TX_MAX_BYTES) refused(`the transaction is ${txBytes(tx)} bytes`);
    const signed = await partiallySignTransaction([p.payer.keyPair], tx);
    own = String(getSignatureFromTransaction(signed));
    transaction = getBase64EncodedWireTransaction(signed);
  } catch (e) {
    if (e instanceof PhxOnboardRefused) throw e;
    throw new PhxOnboardRefused(`Phoenix onboarding refused before sending: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
  }
  const r = await io.sendRegisterIxs({ transaction, traderAuthority: p.owner, txFeePayer: payer, maxPositions: PHX_ONBOARD_MAX_POSITIONS });
  if (r?.signature !== own) throw new Error(`Phoenix answered signature ${String(r?.signature)}, ours is ${own}: check both on chain`);
  return waitConfirmed(io.status, own, o.sleep ? { sleep: o.sleep } : {});
}

// ---------- onboarding paid by the customer's own wallet ----------

/** The wallet returned something other than the opening it was given (it added or changed instructions): refused, nothing sent to Phoenix. */
export class PhxWalletChangedTx extends PhxOnboardRefused {}

/**
 * The opening of `owner`'s Phoenix account with HIS wallet as fee payer (he pays the account rent and the network fee): Phoenix's own answer,
 * checked like Mark's (phxOnboardingFrom with payer = owner: only the customer and Phoenix's onboarder sign, only Phoenix instructions), compiled
 * without compute budget, unsigned. Throws PhxOnboardRefused when anything is off (nothing was sent).
 */
export async function phxCustomerOnboardingTx(io: Pick<PhxOnboardIo, "buildRegisterIxs" | "traderPda" | "phoenixProgram" | "latestBlockhash">, owner: string): Promise<{ tx: string; onboarder: string; validUntilBlockHeight: bigint }> {
  try {
    const [traderPda, resp] = await Promise.all([io.traderPda(owner), io.buildRegisterIxs({ traderAuthority: owner, txFeePayer: owner, maxPositions: PHX_ONBOARD_MAX_POSITIONS })]);
    const ob = phxOnboardingFrom(resp, { owner, payer: owner, traderPda, phoenixProgram: io.phoenixProgram() });
    const bh = await io.latestBlockhash();
    const tx = compileUnsigned(owner, ob.ixs, bh);
    const req = requiredSigners(tx);
    if (req.length !== 2 || req[0] !== owner || !req.includes(ob.onboarder)) refused(`the message requires signers ${req.join(", ")}`);
    if (txBytes(tx) > SOLANA_TX_MAX_BYTES) refused(`the transaction is ${txBytes(tx)} bytes`);
    return { tx: txBase64(tx), onboarder: ob.onboarder, validUntilBlockHeight: bh.lastValidBlockHeight };
  } catch (e) {
    if (e instanceof PhxOnboardRefused) throw e;
    throw new PhxOnboardRefused(`Phoenix onboarding refused before sending: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
  }
}

/**
 * Hands the customer's signed opening to Phoenix (its onboarder co-signs and sends). Before that, refuses (PhxWalletChangedTx / PhxOnboardRefused,
 * nothing sent) unless the signed copy carries exactly the message that was built (`built`) and a valid signature of `owner`, and the
 * onboarder's slot is still empty. Resolves with the signature once "confirmed"; any error after the hand-over: it may have been sent.
 */
export async function phxSendCustomerOnboarding(io: Pick<PhxOnboardIo, "sendRegisterIxs" | "status">, owner: string, built: string, signed: string, o: { sleep?: (ms: number) => Promise<void> } = {}): Promise<string> {
  const dec = getTransactionDecoder(), b64 = getBase64Encoder();
  let want, got;
  try { want = dec.decode(b64.encode(built)); got = dec.decode(b64.encode(signed)); }
  catch { return refused("the signed opening is not a readable transaction"); }
  const a = new Uint8Array(want.messageBytes), b = new Uint8Array(got.messageBytes);
  if (a.length !== b.length || a.some((x, i) => x !== b[i])) throw new PhxWalletChangedTx("Phoenix onboarding refused before sending: the wallet changed the opening transaction");
  const signers = Object.keys(got.signatures);
  if (signers.length !== 2 || !signers.includes(owner)) refused(`the signed opening has signers ${signers.join(", ")}`);
  const mine = got.signatures[owner as never] as SignatureBytes | null;
  if (!mine || !(await verifySignature(await getPublicKeyFromAddress(address(owner)), mine, b))) refused("the opening carries no valid signature of this wallet");
  if (signers.some((k) => k !== owner && got.signatures[k as never])) refused("the onboarder's signature slot is not empty");
  const own = getBase58Decoder().decode(mine!);
  const r = await io.sendRegisterIxs({ transaction: signed, traderAuthority: owner, txFeePayer: owner, maxPositions: PHX_ONBOARD_MAX_POSITIONS });
  if (r?.signature !== own) throw new Error(`Phoenix answered signature ${String(r?.signature)}, ours is ${own}: check both on chain`);
  return waitConfirmed(io.status, own, o.sleep ? { sleep: o.sleep } : {});
}

/** The network side of building (the real one wraps the Phoenix SDK; tests use fakes). */
export type PhxTxBuilder = {
  latestBlockhash(): Promise<Blockhash>;
  /** USDC from the customer's wallet into his Phoenix trader account (the SDK's buildDepositIxs; the customer signs) */
  depositIxs(owner: string, amount: bigint): Promise<Instruction[]>;
  /** DelegateTrader: sets the position authority of the customer's trader account. Mark's key = follow; the customer's own wallet = revoke. */
  delegateIxs(owner: string, newPositionAuthority: string): Promise<Instruction[]>;
  /** WithdrawFunds from the customer's Phoenix account back to his wallet (the customer signs) */
  withdrawIxs(owner: string, amount: bigint): Promise<Instruction[]>;
  /**
   * Registers (or, for an existing account without DepositCollateral, activates) `owner`'s Phoenix trader account through Phoenix's public
   * onboarding API, paid and partially signed by `payer` (Mark's fee payer), co-signed and sent by Phoenix (phxOnboard). Resolves with the
   * signature once "confirmed". A PhxOnboardRefused means nothing was sent; any other error: it may have been sent.
   */
  onboard(p: { owner: string; payer: KeyPairSigner }): Promise<string>;
  /** The customer-paid opening (phxCustomerOnboardingTx / phxSendCustomerOnboarding). Optional: without it only the paid-by-Mark path exists. */
  customerOnboarding?: {
    build(owner: string): Promise<{ tx: string; validUntilBlockHeight: bigint }>;
    send(owner: string, built: string, signed: string): Promise<string>;
  };
  /** Whether `owner`'s trader account (index 0 / 0) can take deposits (DepositCollateral capability); undefined = no trader account. Throws when unreadable. */
  activated(owner: string): Promise<boolean | undefined>;
  /** USDC (base units) in the customer's wallet (all his USDC token accounts). Throws when unreadable. */
  walletUsdc(owner: string): Promise<bigint>;
  /** The equity of the customer's Phoenix account in USD (0 = no account). Throws when unreadable. */
  equityUsd(owner: string): Promise<number>;
};

// ---------- the real builder (never used by the tests) ----------

const A = (s: string) => s as never;   // the SDK uses branded address types

/** Unverified against mainnet: shapes follow the SDK 0.8.2 types and scripts/phoenix-proof.ts. See the Task 6 report. */
/** `client`: only for the drift test (tests/follow-sol.test.ts), a client whose exchange snapshot is stubbed, so the REAL builders run without network. */
export function realPhxTx(o: { apiUrl: string; rpcUrl: string; client?: ReturnType<typeof createPhoenixClient> }): PhxTxBuilder & { dispose(): void } {
  const client = o.client ?? createPhoenixClient({ apiUrl: o.apiUrl, rpcUrl: o.rpcUrl, exchangeMetadata: { stream: false } });
  const kit = createSolanaRpc(o.rpcUrl);
  const api = client.api as any;
  const onboardIo = (): PhxOnboardIo => ({
    buildRegisterIxs: (r) => api.exchange().buildRegisterIxs(r),
    sendRegisterIxs: (r) => api.exchange().sendRegisterIxs(r),
    traderPda: async (owner) => String(await client.pda.getTraderAddress({ authority: A(owner), traderPdaIndex: 0, subaccountIndex: 0 })),
    phoenixProgram: () => String(client.pda.getProgramAddress()),
    latestBlockhash: async () => {
      const { value } = await kit.getLatestBlockhash({ commitment: "confirmed" }).send();
      return { blockhash: String(value.blockhash), lastValidBlockHeight: BigInt(value.lastValidBlockHeight) };
    },
    status: async (sig) => (await kit.getSignatureStatuses([sig as never]).send()).value[0] as never,
  });
  return {
    dispose: () => { try { client.dispose(); } catch { /* ignore */ } },
    latestBlockhash: async () => {
      const { value } = await kit.getLatestBlockhash({ commitment: "confirmed" }).send();
      return { blockhash: String(value.blockhash), lastValidBlockHeight: BigInt(value.lastValidBlockHeight) };
    },
    depositIxs: async (owner, amount) => (await client.ixs.buildDepositIxs({ authority: A(owner), amount })).instructions as unknown as Instruction[],
    delegateIxs: async (owner, pa) => [await client.ixs.buildDelegateTrader({ traderWallet: A(owner), traderPdaIndex: 0, traderSubaccountIndex: 0, newPositionAuthority: address(pa) }) as unknown as Instruction],
    withdrawIxs: async (owner, amount) => (await client.ixs.buildWithdrawIxs({ authority: A(owner), amount })).instructions as unknown as Instruction[],
    onboard: (p) => phxOnboard(onboardIo(), p),
    customerOnboarding: {
      build: (owner) => phxCustomerOnboardingTx(onboardIo(), owner),
      send: (owner, built, signed) => phxSendCustomerOnboarding(onboardIo(), owner, built, signed),
    },
    activated: async (owner) => {
      const at = String(await client.pda.getTraderAddress({ authority: A(owner), traderPdaIndex: 0, subaccountIndex: 0 }));
      const r = await kit.getAccountInfo(address(at), { encoding: "base64", commitment: "confirmed" }).send();
      if (!r.value) return undefined;
      return hasReferralActivationCapabilities(getTraderDecoder().decode(getBase64Encoder().encode((r.value.data as unknown as [string, string])[0])).state.flags);
    },
    walletUsdc: async (owner) => {
      const r = await kit.getTokenAccountsByOwner(address(owner), { mint: address(String(USDC_MINT_ADDRESS)) }, { encoding: "jsonParsed" }).send();
      let sum = 0n;
      for (const a of r.value as any[]) {
        const amt = a?.account?.data?.parsed?.info?.tokenAmount?.amount;
        if (typeof amt !== "string" || !/^\d+$/.test(amt)) throw new Error("wallet USDC unreadable");
        sum += BigInt(amt);
      }
      return sum;
    },
    equityUsd: async (owner) => {
      try { return phxEquityUsd(await api.traders().getTraderStateSnapshot(owner, { traderPdaIndex: 0 })); }
      catch (e) { if (/not ?found|404/i.test(String((e as Error)?.message ?? e))) return 0; throw e; }
    },
  };
}
