/**
 * The customer's own Solana wallet through the Wallet Standard (Phantom, Solflare, Backpack, …). The page never sees a key: the wallet signs
 * the texts and the transactions the server built, and sends the transactions itself.
 */
import { getBase58Decoder } from "@solana/kit";
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { useSyncExternalStore } from "react";
import { api, type Auth } from "./api";

const CHAIN = "solana:mainnet";
type State = { wallets: Wallet[]; wallet: Wallet | null; account: WalletAccount | null; connecting: boolean };
let state: State = { wallets: [], wallet: null, account: null, connecting: false };
const subs = new Set<() => void>();
const set = (p: Partial<State>) => { state = { ...state, ...p }; subs.forEach((f) => f()); };

const isSolana = (w: Wallet) => w.chains.some((c) => c.startsWith("solana:")) && "standard:connect" in w.features && "solana:signAndSendTransaction" in w.features;

if (typeof window !== "undefined") {
  const reg = getWallets();
  const refresh = () => set({ wallets: reg.get().filter(isSolana) });
  refresh();
  reg.on("register", refresh);
  reg.on("unregister", refresh);
  // reconnect silently to the wallet used last time
  const last = localStorage.getItem("wallet");
  if (last) setTimeout(() => { const w = state.wallets.find((x) => x.name === last); if (w) void connect(w, true).catch(() => undefined); }, 300);
}

export function useWallet() {
  return useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => state);
}
export const address = () => state.account?.address ?? null;

export async function connect(w: Wallet, silent = false) {
  set({ connecting: true });
  try {
    const f = w.features["standard:connect"] as { connect: (i?: { silent?: boolean }) => Promise<{ accounts: readonly WalletAccount[] }> };
    const { accounts } = await f.connect(silent ? { silent: true } : undefined);
    const account = accounts.find((a) => a.chains.some((c) => c.startsWith("solana:"))) ?? accounts[0] ?? null;
    if (!account) throw new Error("The wallet shared no account.");
    set({ wallet: w, account });
    localStorage.setItem("wallet", w.name);
    const ev = w.features["standard:events"] as { on: (e: "change", f: (p: { accounts?: readonly WalletAccount[] }) => void) => () => void } | undefined;
    ev?.on("change", ({ accounts }) => { if (accounts) set({ account: accounts[0] ?? null }); });
  } finally { set({ connecting: false }); }
}

export async function disconnect() {
  const f = state.wallet?.features["standard:disconnect"] as { disconnect: () => Promise<void> } | undefined;
  await f?.disconnect().catch(() => undefined);
  localStorage.removeItem("wallet");
  set({ wallet: null, account: null });
}

const b58 = getBase58Decoder();
const b64ToBytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

function need() {
  if (!state.wallet || !state.account) throw new Error("Connect your wallet first.");
  return { wallet: state.wallet, account: state.account };
}

export async function signText(text: string): Promise<string> {
  const { wallet, account } = need();
  const f = wallet.features["solana:signMessage"] as { signMessage: (...i: { account: WalletAccount; message: Uint8Array }[]) => Promise<{ signature: Uint8Array }[]> } | undefined;
  if (!f) throw new Error(`${wallet.name} cannot sign messages.`);
  const [r] = await f.signMessage({ account, message: new TextEncoder().encode(text) });
  return b58.decode(r!.signature);
}

/** The wallet signs and sends one transaction the server built (base64). Returns the signature (base58). */
export async function signAndSend(txB64: string): Promise<string> {
  const { wallet, account } = need();
  const f = wallet.features["solana:signAndSendTransaction"] as { signAndSendTransaction: (...i: { account: WalletAccount; chain: string; transaction: Uint8Array; options?: { commitment?: string } }[]) => Promise<{ signature: Uint8Array }[]> };
  const [r] = await f.signAndSendTransaction({ account, chain: CHAIN, transaction: b64ToBytes(txB64), options: { commitment: "confirmed" } });
  return b58.decode(r!.signature);
}

/**
 * The wallet only SIGNS a transaction (it is not sent: another party still has to co-sign). `signed`: the signed transaction (base64). Otherwise
 * why not: the wallet has no sign-only feature, or it changed what it signed (it added its own instructions: the message bytes differ).
 */
export async function signOnly(txB64: string): Promise<{ signed: string } | { why: "no-sign-only" | "changed"; wallet: string; detail?: string }> {
  const { wallet, account } = need();
  const f = wallet.features["solana:signTransaction"] as { signTransaction: (...i: { account: WalletAccount; chain: string; transaction: Uint8Array }[]) => Promise<{ signedTransaction: Uint8Array }[]> } | undefined;
  if (!f) return { why: "no-sign-only", wallet: wallet.name };
  const sent = b64ToBytes(txB64);
  const [r] = await f.signTransaction({ account, chain: CHAIN, transaction: sent });
  const got = r!.signedTransaction;
  if (sameMessage(sent, got)) return { signed: bytesToB64(got) };
  const detail = `sent ${sent.length} bytes, got back ${got.length} bytes`;
  console.warn(`[opening] ${wallet.name} changed the transaction while signing (${detail})`);
  return { why: "changed", wallet: wallet.name, detail };
}

/** A wire transaction is [n signatures (compact-u16, n < 128 here) | n * 64 bytes | message]: same message = same bytes after the signatures. */
function sameMessage(a: Uint8Array, b: Uint8Array): boolean {
  const ma = a.subarray(1 + a[0]! * 64), mb = b.subarray(1 + b[0]! * 64);
  return a[0] === b[0] && ma.length === mb.length && ma.every((x, i) => x === mb[i]);
}
const bytesToB64 = (u: Uint8Array) => { let s = ""; for (const x of u) s += String.fromCharCode(x); return btoa(s); };

/** Several transactions, strictly in order (deposit before permission). */
export async function signAndSendAll(txs: string[], onStep?: (i: number) => void): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < txs.length; i++) { onStep?.(i); out.push(await signAndSend(txs[i]!)); }
  return out;
}

// ---------- signed sign-in ----------

const SESSION_MS = 55 * 60_000;
/** The 1-hour session signature for reads and for steps that need no fresh approval. Asked from the wallet once an hour. */
export async function session(account: string, ask = true): Promise<Auth | null> {
  const key = `session:${account}`;
  try {
    const s = JSON.parse(localStorage.getItem(key) ?? "null") as Auth | null;
    if (s && Date.now() - s.ts < SESSION_MS) return s;
  } catch { /* sign again */ }
  if (!ask) return null;
  const ts = Date.now();
  const signature = await signText(await api.authMessage({ op: "session", account, ts }));
  const s = { ts, signature };
  localStorage.setItem(key, JSON.stringify(s));
  return s;
}

/** A fresh signature for one action (start, pause, resume, settings, stop, withdraw), over exactly the values it changes. */
export async function actionAuth(op: string, account: string, v: { amountUsdc?: string; sharePct?: number; leverage?: number; riskAck?: boolean; maxDailyLossPct?: number } = {}): Promise<Auth> {
  const ts = Date.now();
  const signature = await signText(await api.authMessage({ op, account, ts, ...v }));
  return { ts, signature, op };
}
