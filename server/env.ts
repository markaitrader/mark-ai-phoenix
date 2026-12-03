/** Configuration from the environment (Bun loads .env). Secrets are read here and never logged. */
const e = process.env;

// lib/phx-send.ts reads SOLANA_RPC_URL: the Helius URL in .env is that RPC.
if (!e.SOLANA_RPC_URL && e.HELIUS_RPC_URL) e.SOLANA_RPC_URL = e.HELIUS_RPC_URL;

const num = (v: string | undefined, d: number) => (v !== undefined && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
const str = (v: string | undefined) => (v && v.trim() ? v.trim() : undefined);

export const env = {
  port: num(e.PORT, 3000),
  network: (e.PHX_NETWORK === "testnet" ? "testnet" : "mainnet") as "mainnet" | "testnet",
  open: e.PHOENIX_OPEN !== "0",
  allow: str(e.PHOENIX_ALLOW)?.split(",").map((s) => s.trim()).filter(Boolean),
  rpcUrl: str(e.SOLANA_RPC_URL),
  phoenixApiUrl: str(e.PHOENIX_API_URL) ?? "https://perp-api.phoenix.trade",
  builderAuthority: str(e.PHX_BUILDER_AUTHORITY),
  feePayerKey: str(e.PHX_FEE_PAYER_KEY),
  masterKey: str(e.FOLLOW_MASTER_KEY),
  callTagSecret: str(e.PHX_CALL_TAG_SECRET),
  markAuthority: str(e.MARK_PHX_AUTHORITY),

  telegram: {
    apiId: num(e.TELEGRAM_API_ID, 0),
    apiHash: str(e.TELEGRAM_API_HASH),
    chat: str(e.TELEGRAM_CHAT),
    sender: str(e.TELEGRAM_SENDER),
    /** whose messages are calls besides TELEGRAM_SENDER: Mark's bot in the group */
    caller: str(e.TELEGRAM_CALLER) ?? "AskMarkAI_bot",
    session: str(e.TELEGRAM_SESSION),
  },

  jup: {
    apiUrl: (str(e.JUP_API_URL) ?? "https://lite-api.jup.ag").replace(/\/$/, ""),
    referralAccount: str(e.JUP_REFERAL_ACCOUNT),
    feeAccount: str(e.JUP_FEE_ACCOUNT),
    feeAccountUsdc: str(e.JUP_FEE_ACCOUNT_USDC),
    feeBps: Math.min(100, Math.max(0, Math.round(num(e.JUP_FEE_BPS, 20)))),
  },

  subscription: {
    usdc: num(e.SUBSCRIPTION_USDC, 5),
    receiverUsdc: str(e.SUBSCRIPTION_RECEIVER_USDC) ?? str(e.JUP_FEE_ACCOUNT_USDC),
  },

  social: { x: str(e.SOCIAL_X) ?? "https://x.com/AskMarkAI", telegram: str(e.SOCIAL_TELEGRAM) },
};

/** What is missing for each part, for the start-up log (names only, never values). */
export function missingConfig(): Record<string, string[]> {
  const m = (pairs: [string, unknown][]) => pairs.filter(([, v]) => !v).map(([k]) => k);
  return {
    phoenix: m([["SOLANA_RPC_URL/HELIUS_RPC_URL", env.rpcUrl], ["FOLLOW_MASTER_KEY", env.masterKey], ["PHX_FEE_PAYER_KEY", env.feePayerKey]]),
    trading: m([["PHX_BUILDER_AUTHORITY", env.builderAuthority], ["PHX_CALL_TAG_SECRET", env.callTagSecret]]),
    telegram: m([["TELEGRAM_API_ID", env.telegram.apiId], ["TELEGRAM_API_HASH", env.telegram.apiHash], ["TELEGRAM_CHAT", env.telegram.chat], ["TELEGRAM_SESSION", env.telegram.session]]),
    swap: m([["JUP_FEE_ACCOUNT_USDC", env.jup.feeAccountUsdc]]),
  };
}
