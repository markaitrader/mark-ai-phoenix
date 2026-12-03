/**
 * Coins in the customer's wallet into USDC through Jupiter, with our platform fee (JUP_FEE_BPS) paid in USDC to JUP_FEE_ACCOUNT_USDC.
 * The server builds the transaction; only the customer's wallet signs it (refused otherwise). Nothing here holds a key.
 */
import { getBase64Encoder, getTransactionDecoder } from "@solana/kit";
import { env } from "../env.js";
import { solana } from "../phoenix/deps.js";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const SOL_MINT = "So11111111111111111111111111111111111111112";
const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
/** SOL kept back for network fees when the customer swaps "all" of it. */
export const SOL_RESERVE_LAMPORTS = 20_000_000n;

export type WalletToken = { mint: string; symbol: string; name: string; icon: string | null; decimals: number; amount: string; uiAmount: number; usdValue: number | null; isUsdc: boolean };

type JupToken = { id: string; name?: string; symbol?: string; icon?: string; decimals?: number; usdPrice?: number };

async function jup<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`${env.jup.apiUrl}${path}`, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  const text = await r.text();
  if (!r.ok) throw new Error(`Jupiter ${r.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text) as T;
}

async function tokenInfo(mints: string[]): Promise<Map<string, JupToken>> {
  const out = new Map<string, JupToken>();
  for (let i = 0; i < mints.length; i += 100) {
    const part = mints.slice(i, i + 100);
    const rows = await jup<JupToken[]>(`/tokens/v2/search?query=${encodeURIComponent(part.join(","))}`).catch(() => [] as JupToken[]);
    for (const t of rows) if (t?.id) out.set(t.id, t);
  }
  return out;
}

/** Everything in the wallet worth showing (SOL included), most valuable first. Dust under 1 cent is left out. */
export async function walletTokens(owner: string): Promise<WalletToken[]> {
  const rpc = solana();
  const [lamports, ...accounts] = await Promise.all([
    rpc.getBalance(owner as never, { commitment: "confirmed" }).send(),
    ...TOKEN_PROGRAMS.map((p) => rpc.getTokenAccountsByOwner(owner as never, { programId: p as never }, { encoding: "jsonParsed", commitment: "confirmed" }).send()),
  ]);
  const held = new Map<string, { amount: bigint; decimals: number }>();
  held.set(SOL_MINT, { amount: BigInt(lamports.value), decimals: 9 });
  for (const res of accounts) {
    for (const a of res.value as any[]) {
      const info = a?.account?.data?.parsed?.info;
      const mint = String(info?.mint ?? ""), amt = String(info?.tokenAmount?.amount ?? "0");
      if (!mint || !/^\d+$/.test(amt) || amt === "0") continue;
      const prev = held.get(mint);
      held.set(mint, { amount: (prev?.amount ?? 0n) + BigInt(amt), decimals: Number(info.tokenAmount.decimals) });
    }
  }
  const info = await tokenInfo([...held.keys()]);
  const out: WalletToken[] = [];
  for (const [mint, h] of held) {
    const t = info.get(mint);
    const ui = Number(h.amount) / 10 ** h.decimals;
    const usd = t?.usdPrice !== undefined ? ui * t.usdPrice : mint === USDC_MINT ? ui : null;
    if (usd !== null && usd < 0.01 && mint !== SOL_MINT && mint !== USDC_MINT) continue;
    if (usd === null && !t) continue;                                  // unknown tokens without a price: not swappable anyway
    out.push({ mint, symbol: t?.symbol ?? (mint === SOL_MINT ? "SOL" : mint.slice(0, 4)), name: t?.name ?? "", icon: t?.icon ?? null, decimals: h.decimals, amount: h.amount.toString(), uiAmount: ui, usdValue: usd, isUsdc: mint === USDC_MINT });
  }
  return out.sort((a, b) => (b.isUsdc ? 1 : 0) - (a.isUsdc ? 1 : 0) || (b.usdValue ?? 0) - (a.usdValue ?? 0));
}

export type Quote = { inputMint: string; inAmount: string; outAmount: string; otherAmountThreshold: string; priceImpactPct: string; routePlan: { swapInfo?: { label?: string } }[]; platformFee?: { amount?: string; feeBps?: number } | null; [k: string]: unknown };
export type QuoteView = { inAmount: string; outAmount: string; minOutUsdc: number; outUsdc: number; feeUsdc: number; feeBps: number; priceImpactPct: number; route: string };

const feeBps = () => (env.jup.feeAccountUsdc ? env.jup.feeBps : 0);

export async function quote(inputMint: string, amount: string, slippageBps = 50): Promise<Quote> {
  if (inputMint === USDC_MINT) throw new Error("this is USDC already: deposit it directly");
  if (!/^\d+$/.test(amount) || BigInt(amount) <= 0n) throw new Error("the amount must be a positive number");
  const s = Math.min(300, Math.max(10, Math.round(slippageBps)));
  const q = new URLSearchParams({ inputMint, outputMint: USDC_MINT, amount, slippageBps: String(s), swapMode: "ExactIn" });
  if (feeBps() > 0) q.set("platformFeeBps", String(feeBps()));
  return jup<Quote>(`/swap/v1/quote?${q}`);
}

export function quoteView(q: Quote): QuoteView {
  const fee = Number(q.platformFee?.amount ?? 0) / 1e6;
  return {
    inAmount: q.inAmount, outAmount: q.outAmount, outUsdc: Number(q.outAmount) / 1e6, minOutUsdc: Number(q.otherAmountThreshold) / 1e6, feeUsdc: fee,
    feeBps: q.platformFee?.feeBps ?? feeBps(), priceImpactPct: Number(q.priceImpactPct) * 100,
    route: [...new Set(q.routePlan.map((r) => r.swapInfo?.label).filter(Boolean))].join(" → ") || "Jupiter",
  };
}

/** The swap for the customer to sign. The answer is checked: the customer pays the fee and is the ONLY signer. */
export async function swapTx(owner: string, q: Quote): Promise<string> {
  const r = await jup<{ swapTransaction?: string }>("/swap/v1/swap", {
    method: "POST",
    body: JSON.stringify({
      quoteResponse: q, userPublicKey: owner, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: 1_000_000, priorityLevel: "high" } },
      ...(feeBps() > 0 ? { feeAccount: env.jup.feeAccountUsdc } : {}),
    }),
  });
  const b64 = r.swapTransaction;
  if (!b64) throw new Error("Jupiter built no transaction");
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
  const signers = Object.keys(tx.signatures);
  if (signers.length !== 1 || signers[0] !== owner) throw new Error("the swap would need other signers than your wallet: refused");
  return b64;
}
