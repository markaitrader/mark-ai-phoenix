/**
 * The real PhxDeps for lib/follow-api-phx.ts: Prisma store, Helius RPC, Phoenix SDK builders, Mark's per-customer keys.
 * Network objects are created lazily, so the server starts (and the page works read-only) without Phoenix configured.
 */
import { createHash, generateKeyPairSync } from "node:crypto";
import { address, createKeyPairSignerFromBytes, createKeyPairSignerFromPrivateKeyBytes, createSolanaRpc, getBase58Decoder, getBase58Encoder, type KeyPairSigner } from "@solana/kit";
import type { PhxCallLevels, PhxDeps } from "../../lib/follow-api-phx.js";
import { connectPhx, phxBalanceUsd, phxOtherSubaccountsUsd, realPhx, type PhxPort } from "../../lib/phxexec-io.js";
import { realPhxTx } from "../../lib/phx-tx.js";
import { phxPersistHooks, phxStateOf } from "../../lib/phx-follow.js";
import { decryptKey, encryptKey, phoenixMax } from "../../lib/followers.js";
import { db } from "../db.js";
import { env } from "../env.js";
import { prismaPhxStore } from "./store.js";

const need = (v: string | undefined, name: string): string => { if (!v) throw new Error(`${name} is not configured`); return v; };

let reader: ReturnType<typeof realPhx> | undefined;
/** Read-only Phoenix access (trader state, prices, position authority). The Flight builder is only used for orders, never here. */
export function phx() {
  return (reader ??= realPhx({ apiUrl: env.phoenixApiUrl, rpcUrl: need(env.rpcUrl, "SOLANA_RPC_URL / HELIUS_RPC_URL"), flight: { builderAuthority: env.builderAuthority ?? "11111111111111111111111111111111" } }));
}
let txb: ReturnType<typeof realPhxTx> | undefined;
export const phxTx = () => (txb ??= realPhxTx({ apiUrl: env.phoenixApiUrl, rpcUrl: need(env.rpcUrl, "SOLANA_RPC_URL / HELIUS_RPC_URL") }));
let kitRpc: ReturnType<typeof createSolanaRpc> | undefined;
export const solana = () => (kitRpc ??= createSolanaRpc(need(env.rpcUrl, "SOLANA_RPC_URL / HELIUS_RPC_URL")));

export async function signerOf(b58: string): Promise<KeyPairSigner> {
  const bytes = new Uint8Array(getBase58Encoder().encode(b58.trim()));
  try {
    if (bytes.length === 64) return await createKeyPairSignerFromBytes(bytes);
    if (bytes.length === 32) return await createKeyPairSignerFromPrivateKeyBytes(bytes);
  } finally { bytes.fill(0); }
  throw new Error("key has the wrong format");
}

/** A fresh ed25519 key for Mark on one customer's account: 64-byte secret (private + public) in base58, as Solana CLIs write it. */
export function newMarkKey(): { secretB58: string; address: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const priv = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const b58 = getBase58Decoder();
  const secret = new Uint8Array(64); secret.set(priv, 0); secret.set(pub, 32);
  const out = { secretB58: b58.decode(secret), address: b58.decode(pub) };
  secret.fill(0); priv.fill(0);
  return out;
}

// ---------- one run at a time per customer (the trading loop's lease) ----------

const leases = new Map<string, Promise<unknown>>();
/** Runs `fn` while no other run holds this customer. Throws "busy" instead of waiting when `wait` is false. */
export async function withLease<T>(account: string, fn: () => Promise<T>, wait = true): Promise<T> {
  const prev = leases.get(account);
  if (prev && !wait) throw new Error("busy: another run of Mark holds this account");
  const run = (prev ?? Promise.resolve()).catch(() => undefined).then(fn);
  leases.set(account, run);
  try { return await run; } finally { if (leases.get(account) === run) leases.delete(account); }
}

/** A Phoenix port on this customer's account with Mark's key, its stored order ids and state, under the lease. */
export async function withPort<T>(account: string, fn: (port: PhxPort, entered: Record<string, number>) => Promise<T>, wait = true): Promise<T> {
  return withLease(account, async () => {
    const f = await db.follower.findUnique({ where: { account } });
    if (!f || !f.agentKeyEnc) throw new Error("no key of Mark's for this account");
    const stored = await db.markOrder.findMany({ where: { account } });
    const oids = new Set(stored.map((o) => o.realId));
    const hooks = phxPersistHooks(phxStateOf(f.phxState), async (s) => { await db.follower.update({ where: { account }, data: { phxState: s as object } }); }, oids);
    const port = await connectPhx({
      traderAuthority: account,
      markKeyB58: decryptKey(f.agentKeyEnc, account, env.masterKey),
      feePayerB58: need(env.feePayerKey, "PHX_FEE_PAYER_KEY"),
      callTagSecret: need(env.callTagSecret, "PHX_CALL_TAG_SECRET"),
      oids,
      ...hooks,
      onOrder: async (localOid, realId, callId) => {
        await db.markOrder.upsert({ where: { account_realId: { account, realId } }, create: { account, realId, callId, localOid }, update: { callId, localOid } });
      },
      onForget: async (realId) => { await db.markOrder.deleteMany({ where: { account, realId } }); },
      onAlert: (text) => { console.warn(`[phoenix ${account.slice(0, 4)}…] ${text}`); },
    });
    try { return await fn(port, (f.entered ?? {}) as Record<string, number>); }
    finally { port.dispose(); }
  }, wait);
}

export async function callLevels(ids: number[]): Promise<PhxCallLevels[]> {
  const rows = await db.call.findMany({ where: { id: { in: ids } } });
  return rows.map((c) => ({ id: c.id, symbol: c.symbol, side: c.side as "LONG" | "SHORT", entry: c.entry, stop: c.stop, tp3: c.tp3, hit_idx: c.hitIdx, opened_at: c.openedAt.toISOString(), status: c.status }));
}

let deps: PhxDeps | undefined;
export function phxDeps(): PhxDeps {
  return (deps ??= {
    store: prismaPhxStore(),
    rpc: {
      positionAuthorityOf: (owner) => phx().rpc.positionAuthorityOf(owner),
      solBalance: (a) => phx().rpc.solBalance(a),
      paidTo: async (signature, to) => {
        const tx = await solana().getTransaction(signature as never, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "jsonParsed" }).send();
        if (!tx) return null;
        const keys = (tx.transaction.message.accountKeys as unknown as { pubkey: string }[]).map((k) => String(k.pubkey));
        const i = keys.indexOf(to);
        const pre = tx.meta?.preBalances ?? [], post = tx.meta?.postBalances ?? [];
        const lamports = i < 0 ? 0 : Number(post[i] ?? 0n) - Number(pre[i] ?? 0n);
        return { from: keys[0] ?? "", lamports, failed: !!tx.meta?.err, blockTimeMs: tx.blockTime ? Number(tx.blockTime) * 1000 : null };
      },
    },
    get tx() { return phxTx(); },
    view: {
      balanceUsd: async (owner) => phxBalanceUsd(await phx().http.traderState(owner)),
      otherSubaccountsUsd: async (owner) => phxOtherSubaccountsUsd(await phx().http.traderState(owner)),
      calls: callLevels,
    },
    feePayer: () => signerOf(need(env.feePayerKey, "PHX_FEE_PAYER_KEY")),
    newMarkKey,
    encrypt: (plain, account) => encryptKey(plain, account, env.masterKey),
    withPort: (account, fn) => withPort(account, fn, false),
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    notifyOwner: async (html) => { console.log(`[owner] ${html.replace(/<[^>]+>/g, "")}`); },
    hashIp: (ip) => createHash("sha256").update(`${env.masterKey ?? ""}:${ip}`).digest("hex").slice(0, 24),
    cfg: { open: env.open, network: env.network, maxFollowers: phoenixMax(), allow: env.allow, inviteOnly: !!env.allow?.length, leverages: [5, 7, 10] },
  } as PhxDeps);
}

export const isAddr = (s: unknown): s is string => { try { address(String(s)); return true; } catch { return false; } };
