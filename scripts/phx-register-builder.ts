/**
 * Registers Mark's Flight builder on Phoenix (once), so his orders carry the agreed builder fee. Entries are refused until the fee on chain
 * is exactly PHX_FEE_BPS (lib/phxexec-io.ts builderFeeProblem).
 *
 *   bun run phx:register-builder              dry run: shows what would happen, sends nothing
 *   bun run phx:register-builder --send       does it
 *   bun run phx:register-builder --key <file> another keypair file (default ~/.config/solana/mark-ai-builder.json)
 *
 * Steps, each only when needed:
 *   1. the builder's own Phoenix trader account, opened and paid by the BUILDER wallet itself (Phoenix co-signs; Mark's fee payer pays nothing),
 *   2. RegisterBuilder with PHX_FEE_BPS, or UpdateFee when a different fee is registered.
 * The builder wallet pays everything: it needs about 0.04 SOL.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { flight } from "@ellipsis-labs/rise";
import {
  createKeyPairSignerFromBytes, createSolanaRpc, getBase64EncodedWireTransaction, getBase64Encoder, getBase64Decoder, getTransactionDecoder, getTransactionEncoder,
  partiallySignTransaction, signTransaction, type Instruction,
} from "@solana/kit";
import { phxFeeBps } from "../lib/phx-fee.js";
import { compileUnsigned } from "../lib/phx-tx.js";
import { waitConfirmed } from "../lib/phx-send.js";
import { env } from "../server/env.js";
import { phx, phxTx } from "../server/phoenix/deps.js";

const args = process.argv.slice(2);
const send = args.includes("--send");
const keyFile = args[args.indexOf("--key") + 1] && args.includes("--key") ? args[args.indexOf("--key") + 1]! : `${homedir()}/.config/solana/mark-ai-builder.json`;
const say = (s: string) => console.log(s);
const stop = (s: string): never => { console.error(`✗ ${s}`); process.exit(1); };

if (!env.rpcUrl) stop("HELIUS_RPC_URL / SOLANA_RPC_URL is not set in .env");
const want = env.builderAuthority ?? stop("PHX_BUILDER_AUTHORITY is not set in .env");
const fee = phxFeeBps();
let bytes: Uint8Array;
try { bytes = Uint8Array.from(JSON.parse(readFileSync(keyFile, "utf8"))); } catch { stop(`cannot read the keypair file ${keyFile}`); }
const builder = await createKeyPairSignerFromBytes(bytes!);
bytes!.fill(0);
if (builder.address !== want) stop(`the key in ${keyFile} is ${builder.address}, but PHX_BUILDER_AUTHORITY is ${want}`);

const rpc = createSolanaRpc(env.rpcUrl!);
const sol = Number((await rpc.getBalance(builder.address, { commitment: "confirmed" }).send()).value) / 1e9;
say(`builder ${builder.address}: ${sol.toFixed(4)} SOL, wanted fee ${fee} bps${send ? "" : "  (dry run: add --send to do it)"}`);

/** Signs `ixs` with the builder as fee payer and only signer, sends, waits for "confirmed". */
async function sendIxs(what: string, ixs: Instruction[]): Promise<void> {
  const { value } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const tx = await signTransaction([builder.keyPair], compileUnsigned(builder.address, ixs, { blockhash: String(value.blockhash), lastValidBlockHeight: BigInt(value.lastValidBlockHeight) }) as never);
  const sig = await rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", preflightCommitment: "confirmed" }).send();
  await waitConfirmed(async (s) => (await rpc.getSignatureStatuses([s as never]).send()).value[0] as never, String(sig));
  say(`✓ ${what}: ${sig}`);
}

// 1. the builder's own Phoenix trader account
const activated = await phxTx().activated(builder.address);
if (activated === true) say("✓ the builder has a Phoenix trader account");
else {
  say(`· the builder has ${activated === undefined ? "no Phoenix trader account" : "a Phoenix account that cannot take deposits yet"}: it opens one, paid by itself`);
  if (sol < 0.035) stop("the builder wallet needs about 0.04 SOL first");
  if (send) {
    const ob = phxTx().customerOnboarding ?? stop("this Phoenix client cannot build a self-paid opening");
    const built = await ob.build(builder.address);
    const t = getTransactionDecoder().decode(getBase64Encoder().encode(built.tx));
    const signed = await partiallySignTransaction([builder.keyPair], t as never);
    const sig = await ob.send(builder.address, built.tx, getBase64Decoder().decode(getTransactionEncoder().encode(signed as never)));
    say(`✓ Phoenix trader account opened: ${sig}`);
  }
}

// 2. the builder registration and its fee
const onChain = await phx().rpc.builderFeeBps(builder.address).catch(() => undefined);
if (onChain === fee) say(`✓ registered with ${fee} bps: nothing to do`);
else if (onChain === undefined) {
  say(`· not registered yet: RegisterBuilder with ${fee} bps`);
  if (send) await sendIxs("registered", [await flight.buildRegisterBuilderIx({ traderAuthority: builder.address as never, feeBps: BigInt(fee) }) as unknown as Instruction]);
} else {
  say(`· registered with ${onChain} bps, wanted ${fee}: UpdateFee`);
  if (send) await sendIxs("fee updated", [await flight.buildUpdateFeeIx({ traderAuthority: builder.address as never, feeBps: BigInt(fee) }) as unknown as Instruction]);
}

if (send) {
  const now = await phx().rpc.builderFeeBps(builder.address).catch(() => undefined);
  say(now === fee ? `✓ done: Mark's Flight builder is active with ${fee} bps` : `✗ the chain shows ${now ?? "no active builder"} (wanted ${fee} bps): check on Phoenix`);
}
process.exit(0);
