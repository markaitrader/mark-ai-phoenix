/**
 * Mark AI Trader: one Bun process serves the React app, the GraphQL API, reads the Telegram group and trades the calls.
 *   bun run dev   (hot reload)       bun run start
 */
import { createYoga } from "graphql-yoga";
import { NoSchemaIntrospectionCustomRule } from "graphql";
import homepage from "../web/index.html";
import { env, missingConfig } from "./env.js";
import { schema } from "./graphql/schema.js";
import { startSiteImport } from "./history/site.js";
import { startTelegram } from "./telegram/listener.js";
import { snapshotMark } from "./trading/engine.js";
import { startReconcile } from "./trading/reconcile.js";

const production = process.env.NODE_ENV === "production";
const yoga = createYoga({
  schema, graphqlEndpoint: "/graphql", landingPage: false, maskedErrors: true, graphiql: !production,
  // the page knows its operations; in production nobody needs to read the schema off the server
  plugins: production ? [{ onValidate: ({ addValidationRule }: { addValidationRule: (r: typeof NoSchemaIntrospectionCustomRule) => void }) => addValidationRule(NoSchemaIntrospectionCustomRule) }] : [],
});

const server = Bun.serve({
  port: env.port,
  development: process.env.NODE_ENV !== "production" && { hmr: true, console: true },
  routes: {
    "/": homepage,
    "/graphql": (req) => yoga.fetch(req),
    "/health": () => Response.json({ ok: true }),
    // Mark's round portrait (public/icons, made from the hero crop): index.html links it, this is for browsers that ask by name
    "/favicon.ico": () => new Response(Bun.file(new URL("../public/icons/favicon-32.png", import.meta.url)), { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } }),
  },
  fetch: () => new Response("Not found", { status: 404 }),
});

console.log(`Mark AI Trader on ${server.url}`);
for (const [part, miss] of Object.entries(missingConfig())) if (miss.length) console.warn(`[config] ${part}: missing ${miss.join(", ")}`);

if (process.env.NO_WORKERS !== "1") {
  // Mark's published record first (the whole history), then the group (live calls are traded)
  await startSiteImport();
  startTelegram().catch((e) => console.error("[telegram] could not start:", String((e as Error)?.message ?? e)));
  startReconcile();                                   // closes, stops and the 7-day limit, even when a message was missed
  if (env.markAuthority) { void snapshotMark(); setInterval(() => void snapshotMark(), 5 * 60_000); }
}
