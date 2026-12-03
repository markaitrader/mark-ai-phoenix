import { defineRailway, github, postgres, preserve, project, service, volume } from "railway/iac";

// Mark AI Trader: one Bun process serves the React app and /graphql, reads the Telegram group and runs the
// trading + reconcile loops. Those loops must never run twice, so the service has exactly one replica.
// Customer data (encrypted per-customer keys, Mark's order ids, subscriptions) lives in Railway Postgres.
// Point-in-time recovery is switched on per database: `railway postgres pitr enable --service postgres`.
//
// Secrets are never written here: preserve() keeps whatever value is set in Railway (dashboard or
// `railway variable set`). See .env.example for what each one means.
export default defineRailway(() => {
  const db = postgres("postgres");
  // The old SQLite volume, no longer used by the app (it held only calls re-imported from markaitrader.com).
  // Kept attached until its removal is approved: detaching it is a destructive change.
  const legacySqlite = volume("mark-data", { sizeMB: 1024, region: "us-west2" });

  const web = service("web", {
    // Every push to main builds and deploys (Railpack detects Bun from bun.lock; postinstall runs prisma generate).
    source: github("markaitrader/mark-ai-phoenix", { branch: "main" }),
    // Schema changes ship as Prisma migrations (prisma/migrations), applied before the new version starts.
    preDeploy: "bunx prisma migrate deploy",
    start: "bun run start",
    healthcheck: "/health",
    healthcheckTimeout: 300,
    replicas: 1,
    volumeMounts: { "/data": legacySqlite },
    env: {
      DATABASE_URL: db.env.DATABASE_URL,

      // --- non-secret settings ---
      PHX_NETWORK: "mainnet",
      PHX_FEE_BPS: "5",
      JUP_FEE_BPS: "20",
      SUBSCRIPTION_USDC: "5",

      // --- secrets and account addresses: values live in Railway only ---
      HELIUS_RPC_URL: preserve(),
      FOLLOW_MASTER_KEY: preserve(),
      PHX_FEE_PAYER_KEY: preserve(),
      PHX_CALL_TAG_SECRET: preserve(),
      PHX_BUILDER_AUTHORITY: preserve(),
      TELEGRAM_API_ID: preserve(),
      TELEGRAM_API_HASH: preserve(),
      TELEGRAM_CHAT: preserve(),
      TELEGRAM_SENDER: preserve(),
      TELEGRAM_SESSION: preserve(),
      JUP_REFERAL_ACCOUNT: preserve(),
      JUP_FEE_ACCOUNT: preserve(),
      JUP_FEE_ACCOUNT_USDC: preserve(),
      SUBSCRIPTION_RECEIVER_USDC: preserve(),
    },
  });

  return project("mark-ai-phoenix", {
    resources: [db, web, legacySqlite],
  });
});
