/**
 * What the app adds around lib/follow-api-phx.ts: more money for a customer who already follows, and the 5 USDC "See every trade" pass.
 * Same rules: unsigned transactions, the customer's wallet is the fee payer and only signer.
 */
import { AccountRole, address, getAddressEncoder, getProgramDerivedAddress, type Instruction } from "@solana/kit";
import { FollowError } from "../../lib/follow-api.js";
import { phxAuth } from "../../lib/follow-api-phx.js";
import { PHX_MIN_DEPOSIT_USDC, packCustomerTxs, usdcBaseUnits, usdcText } from "../../lib/phx-tx.js";
import { db } from "../db.js";
import { env } from "../env.js";
import { USDC_MINT } from "../swap/jupiter.js";
import { phxDeps, solana } from "./deps.js";

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const MONTH_MS = 30 * 86_400_000;
const fail = (status: number, m: string): never => { throw new FollowError(status, m); };

/** More USDC into the Phoenix account of a customer who follows already (start refuses a following wallet). */
export async function depositMore(body: { account: string; auth: unknown; amountUsdc: string }) {
  const d = phxDeps();
  const amount = usdcBaseUnits(body.amountUsdc);
  if (amount === undefined || amount <= 0n) return fail(400, "The amount must be a positive number of USDC.");
  await phxAuth(d, body.account, body.auth, ["session"]);
  const row = await d.store.get(body.account);
  if (!row || (row.status !== "active" && row.status !== "paused")) return fail(409, `Follow Mark first: the first deposit (at least ${PHX_MIN_DEPOSIT_USDC} USDC) also gives Mark his permission.`);
  const held = await d.tx.walletUsdc(body.account).catch(() => null);
  if (held === null) return fail(503, "Could not read your wallet right now. Please try again.");
  if (held < amount) return fail(400, `Your wallet holds ${usdcText(held)} USDC, less than the ${usdcText(amount)} USDC you want to deposit.`);
  const [bh, ixs] = await Promise.all([d.tx.latestBlockhash(), d.tx.depositIxs(body.account, amount)]);
  const packed = packCustomerTxs(body.account, [{ kind: "deposit", ixs }], bh);
  return { ok: true, txs: packed.txs, kinds: packed.kinds, amountUsdc: usdcText(amount), validUntilBlockHeight: bh.lastValidBlockHeight.toString() };
}

// ---------- See every trade ----------

async function ataOf(owner: string, mint: string): Promise<string> {
  const enc = getAddressEncoder();
  const [pda] = await getProgramDerivedAddress({ programAddress: address(ATA_PROGRAM), seeds: [enc.encode(address(owner)), enc.encode(address(TOKEN_PROGRAM)), enc.encode(address(mint))] });
  return String(pda);
}

function transferChecked(source: string, mint: string, dest: string, owner: string, amount: bigint, decimals: number): Instruction {
  const data = new Uint8Array(10); const v = new DataView(data.buffer);
  v.setUint8(0, 12); v.setBigUint64(1, amount, true); v.setUint8(9, decimals);
  return {
    programAddress: address(TOKEN_PROGRAM),
    accounts: [
      { address: address(source), role: AccountRole.WRITABLE }, { address: address(mint), role: AccountRole.READONLY },
      { address: address(dest), role: AccountRole.WRITABLE }, { address: address(owner), role: AccountRole.READONLY_SIGNER },
    ],
    data,
  } as Instruction;
}

const passPrice = () => BigInt(Math.round(env.subscription.usdc * 1e6));

export async function activePass(account: string | undefined) {
  if (!account) return null;
  return db.subscription.findFirst({ where: { account, until: { gt: new Date() } }, orderBy: { until: "desc" } });
}

export async function buildPass(account: string) {
  const to = env.subscription.receiverUsdc;
  if (!to) return fail(503, "Subscriptions are not set up yet.");
  const d = phxDeps();
  const held = await d.tx.walletUsdc(account).catch(() => null);
  if (held !== null && held < passPrice()) return fail(400, `Your wallet holds ${usdcText(held)} USDC, the pass costs ${usdcText(passPrice())} USDC.`);
  const bh = await d.tx.latestBlockhash();
  const ix = transferChecked(await ataOf(account, USDC_MINT), USDC_MINT, to, account, passPrice(), 6);
  const packed = packCustomerTxs(account, [{ kind: "pass", ixs: [ix] }], bh);
  return { tx: packed.txs[0]!, amountUsdc: usdcText(passPrice()), validUntilBlockHeight: bh.lastValidBlockHeight.toString() };
}

/** The pass is given only for a landed transfer of at least the price, from this wallet to our account, used once. */
export async function confirmPass(account: string, signature: string) {
  const to = env.subscription.receiverUsdc;
  if (!to) return fail(503, "Subscriptions are not set up yet.");
  if (await db.subscription.findUnique({ where: { signature } })) return fail(409, "This payment was used already.");
  let tx: any = null;
  for (let i = 0; i < 8 && !tx; i++) {
    tx = await solana().getTransaction(signature as never, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "jsonParsed" }).send().catch(() => null);
    if (!tx) await new Promise((r) => setTimeout(r, 1500));
  }
  if (!tx) return fail(409, "The payment is not confirmed yet. Wait a few seconds and try again; it is not lost.");
  if (tx.meta?.err) return fail(400, "The payment did not go through on Solana. Nothing was paid.");
  if (tx.blockTime && Date.now() - Number(tx.blockTime) * 1000 > 86_400_000) return fail(400, "This payment is too old.");
  const ixs: any[] = tx.transaction.message.instructions ?? [];
  const paid = ixs.some((ix) => {
    const p = ix?.parsed, info = p?.info;
    if (!info || (p.type !== "transferChecked" && p.type !== "transfer")) return false;
    const amount = BigInt(String(info.tokenAmount?.amount ?? info.amount ?? "0"));
    return info.destination === to && (info.authority === account || info.multisigAuthority === account) && amount >= passPrice() && (p.type === "transfer" || info.mint === USDC_MINT);
  });
  if (!paid) return fail(400, "This is not a payment for the pass from this wallet.");
  const prev = await activePass(account);
  const from = prev ? prev.until.getTime() : Date.now();
  return db.subscription.create({ data: { account, signature, amount: usdcText(passPrice()), until: new Date(from + MONTH_MS) } });
}
