/**
 * The app's GraphQL API. Sign-up and account management go through lib/follow-api-phx.ts unchanged (same checks, same signed texts);
 * the results of those calls are passed through as JSON so nothing of their meaning is lost on the way.
 */
import { GraphQLError, GraphQLScalarType, Kind, type ValueNode } from "graphql";
import { createSchema } from "graphql-yoga";
import { FollowError } from "../../lib/follow-api.js";
import { settingsValue } from "../../lib/follow-api.js";
import {
  phxAuth, phxAuthMessage, phxConfirm, phxOpenSigned, phxOpening, phxPause, phxResume, phxSettings, phxStart, phxStartValue, phxStatus, phxStop, phxWithdrawTx, publicPhxConfig, type PhxAuthOp,
} from "../../lib/follow-api-phx.js";
import { RULES } from "../../lib/challenge.js";
import { usdcBaseUnits } from "../../lib/phx-tx.js";
import { db } from "../db.js";
import { env, missingConfig } from "../env.js";
import { phx, phxDeps, isAddr } from "../phoenix/deps.js";
import { activePass, buildPass, confirmPass, depositMore } from "../phoenix/extra.js";
import { phxWithdrawable } from "../phoenix/view.js";
import { phxBalanceUsd } from "../../lib/phxexec-io.js";
import { quote, quoteView, swapTx, walletTokens } from "../swap/jupiter.js";
import { performance, thin, type Range } from "../trading/performance.js";
import { rules, shield } from "./shield.js";

const typeDefs = /* GraphQL */ `
  scalar JSON

  enum Range { D1 W1 M1 ALL }

  input AuthInput { ts: Float!, signature: String!, op: String }

  type Point { t: Float!, v: Float! }
  type Performance {
    "what 1,000 USD put in at the start of the window are worth now"
    valueUsd: Float!, pnlUsd: Float!, pnlPct: Float!, since: Float, exposureUsd: Float!, exposureX: Float!, openCount: Int!
    source: String!, points: [Point!]!
  }
  type CallView {
    id: Int!, symbol: String!, side: String!, entry: Float!, stop: Float!, tp1: Float, tp2: Float, tp3: Float, hitIdx: Int!
    status: String!, openedAt: Float!, closedAt: Float, closePx: Float, markPx: Float, pnlPct: Float
  }
  type Feed { locked: Boolean!, until: Float, priceUsdc: Float!, open: [CallView!]!, latest: [CallView!]!, openCount: Int!, latestCount: Int! }
  type Token { mint: String!, symbol: String!, name: String!, icon: String, decimals: Int!, amount: String!, uiAmount: Float!, usdValue: Float, isUsdc: Boolean! }
  type SwapQuote { inAmount: String!, outAmount: String!, outUsdc: Float!, minOutUsdc: Float!, feeUsdc: Float!, feeBps: Int!, priceImpactPct: Float!, route: String! }
  type SwapTx { id: Int!, tx: String!, quote: SwapQuote! }
  type Activity { id: Int!, callId: Int!, symbol: String!, side: String!, action: String!, size: Float, price: Float, pnlUsd: Float, note: String, at: Float! }

  type Query {
    "Public settings: minimum deposit, fees, leverages, the terms to accept, links"
    config: JSON!
    performance(range: Range!): Performance!
    "Open positions and latest calls; locked without a pass"
    feed(account: String, auth: AuthInput): Feed!
    "The exact text the wallet signs for an operation"
    authMessage(op: String!, account: String!, ts: Float!, amountUsdc: String, sharePct: Int, leverage: Int, riskAck: Boolean, maxDailyLossPct: Int): String!
    follower(account: String!, auth: AuthInput!): JSON!
    walletTokens(account: String!): [Token!]!
    swapQuote(inputMint: String!, amount: String!, slippageBps: Int): SwapQuote!
    activity(account: String!, auth: AuthInput!): [Activity!]!
  }

  type Mutation {
    startFollow(account: String!, auth: AuthInput!, amountUsdc: String, sharePct: Int, leverage: Int, riskAck: Boolean, consent: JSON!): JSON!
    openAccount(account: String!, auth: AuthInput!, paid: String!, amountUsdc: String): JSON!
    "The opening of a Phoenix account, paid and signed by the customer's own wallet"
    openSigned(account: String!, auth: AuthInput!, signed: String!, amountUsdc: String): JSON!
    confirmFollow(account: String!, auth: AuthInput!): JSON!
    pause(account: String!, auth: AuthInput!): JSON!
    resume(account: String!, auth: AuthInput!): JSON!
    updateSettings(account: String!, auth: AuthInput!, sharePct: Int!, maxDailyLossPct: Int!, leverage: Int, riskAck: Boolean): JSON!
    stopFollow(account: String!, auth: AuthInput!): JSON!
    withdraw(account: String!, auth: AuthInput!, amountUsdc: String!): JSON!
    deposit(account: String!, auth: AuthInput!, amountUsdc: String!): JSON!
    buildSwap(account: String!, auth: AuthInput!, inputMint: String!, amount: String!, slippageBps: Int): SwapTx!
    "Records the signature of a swap built for this account (only once)"
    swapSent(id: Int!, account: String!, auth: AuthInput!, signature: String!): Boolean!
    buildPass(account: String!, auth: AuthInput!): JSON!
    confirmPass(account: String!, auth: AuthInput!, signature: String!): Feed!
  }
`;

const parseLiteral = (ast: ValueNode): unknown => {
  switch (ast.kind) {
    case Kind.STRING: case Kind.BOOLEAN: return ast.value;
    case Kind.INT: case Kind.FLOAT: return Number(ast.value);
    case Kind.OBJECT: return Object.fromEntries(ast.fields.map((f) => [f.name.value, parseLiteral(f.value)]));
    case Kind.LIST: return ast.values.map(parseLiteral);
    default: return null;
  }
};
const JSONScalar = new GraphQLScalarType({ name: "JSON", serialize: (v) => v, parseValue: (v) => v, parseLiteral });

/** FollowError keeps its message and status; anything else is logged and hidden. */
async function safe<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); }
  catch (e) {
    if (e instanceof FollowError) throw new GraphQLError(e.message, { extensions: { code: "FOLLOW", status: e.status } });
    if (e instanceof GraphQLError) throw e;
    const m = String((e as Error)?.message ?? e);
    if (/not configured|Jupiter|USDC|refused|amount/i.test(m)) throw new GraphQLError(m.slice(0, 240), { extensions: { code: "BAD_REQUEST" } });
    console.error("[graphql]", e);
    throw new GraphQLError("Something went wrong, please try again.", { extensions: { code: "INTERNAL" } });
  }
}
const needAddr = (a: string) => { if (!isAddr(a)) throw new GraphQLError("invalid Solana wallet address", { extensions: { code: "BAD_REQUEST" } }); return a; };
const authOf = (a: { ts: number; signature: string; op?: string | null }) => ({ ts: a.ts, signature: a.signature, ...(a.op ? { op: a.op } : {}) });

// ---------- prices (cached a few seconds) ----------

const midCache = new Map<string, { at: number; v: number | undefined }>();
async function mid(symbol: string): Promise<number | undefined> {
  const c = midCache.get(symbol);
  if (c && Date.now() - c.at < 15_000) return c.v;
  let v: number | undefined;
  try { if (env.rpcUrl) v = await phx().http.mid(symbol); } catch { v = undefined; }
  midCache.set(symbol, { at: Date.now(), v });
  return v;
}

type CallRow = Awaited<ReturnType<typeof db.call.findMany>>[number];
async function callView(c: CallRow) {
  const markPx = c.status === "open" ? await mid(c.symbol) : undefined;
  const ref = c.status === "open" ? markPx : c.closePx ?? undefined;
  const d = c.side === "LONG" ? 1 : -1;
  return {
    id: c.id, symbol: c.symbol, side: c.side, entry: c.entry, stop: c.stop, tp1: c.tp1, tp2: c.tp2, tp3: c.tp3, hitIdx: c.hitIdx, status: c.status,
    openedAt: c.openedAt.getTime(), closedAt: c.closedAt?.getTime() ?? null, closePx: c.closePx, markPx: markPx ?? null,
    pnlPct: ref ? d * (ref / c.entry - 1) * 100 * RULES.leverage : null,
  };
}

async function feed(account?: string | null, auth?: { ts: number; signature: string; op?: string | null } | null) {
  const [openRows, latestRows] = await Promise.all([
    db.call.findMany({ where: { status: "open" }, orderBy: { openedAt: "desc" } }),
    db.call.findMany({ orderBy: { openedAt: "desc" }, take: 12 }),
  ]);
  let pass = null;
  if (account && auth && isAddr(account)) {
    try { await phxAuth(phxDeps(), account, authOf(auth), ["session"]); pass = await activePass(account); } catch { pass = null; }
  }
  const locked = !pass;
  return {
    locked, until: pass?.until.getTime() ?? null, priceUsdc: env.subscription.usdc, openCount: openRows.length, latestCount: latestRows.length,
    open: locked ? [] : await Promise.all(openRows.map(callView)),
    latest: locked ? [] : await Promise.all(latestRows.map(callView)),
  };
}

/** The free money on the customer's Phoenix account (null when Phoenix cannot be read: the withdrawal is then left to Phoenix's own check). */
const withdrawableOf = (account: string) => phx().http.traderState(account).then(phxWithdrawable, () => null);

export const schema = createSchema({
  typeDefs,
  // every Query and Mutation field passes its rule in ./shield.ts first (wallet signature, rate limit)
  resolvers: shield({
    JSON: JSONScalar,
    Query: {
      config: () => {
        const base = (() => { try { return publicPhxConfig(phxDeps()); } catch { return {}; } })();
        return {
          ...base, rules: { marginFrac: RULES.marginFrac, leverage: RULES.leverage, maxOpen: RULES.maxOpen, stopPct: RULES.stopPct, tpPcts: RULES.tpPcts },
          swapFeeBps: env.jup.feeAccountUsdc ? env.jup.feeBps : 0, passUsdc: env.subscription.usdc, social: env.social,
          ready: Object.fromEntries(Object.entries(missingConfig()).map(([k, v]) => [k, v.length === 0])),
        };
      },
      performance: async (_: unknown, a: { range: Range }) => {
        const now = Date.now();
        const [calls, snaps] = await Promise.all([db.call.findMany(), db.equitySnapshot.findMany({ orderBy: { at: "asc" } })]);
        const open = [...new Set(calls.filter((c) => c.status === "open").map((c) => c.symbol))];
        const mids = Object.fromEntries(await Promise.all(open.map(async (s) => [s, await mid(s)] as const)));
        const byAt = (src: string) => snaps.filter((x) => x.source === src).map((x) => ({ t: x.at.getTime(), v: x.equityUsd }));
        const p = performance({
          range: a.range, nowMs: now, mids,
          curves: [{ source: "account", points: byAt("phoenix") }, { source: "site", points: byAt("site") }],
          calls: calls.map((c) => ({ id: c.id, symbol: c.symbol, side: c.side as "LONG" | "SHORT", entry: c.entry, openedAt: c.openedAt.getTime(), closedAt: c.closedAt?.getTime() ?? null, closePx: c.closePx, status: c.status })),
        });
        return { ...p, points: thin(p.points) };
      },
      feed: (_: unknown, a: { account?: string; auth?: { ts: number; signature: string; op?: string } }) => safe(() => feed(a.account, a.auth)),
      authMessage: (_: unknown, a: { op: string; account: string; ts: number; amountUsdc?: string; sharePct?: number; leverage?: number; riskAck?: boolean; maxDailyLossPct?: number }) => {
        const op = a.op as PhxAuthOp;
        if (!["session", "start", "pause", "resume", "settings", "stop", "withdraw"].includes(op)) throw new GraphQLError("unknown operation");
        let value = "";
        if (op === "start") value = phxStartValue(usdcBaseUnits(a.amountUsdc ?? "0") ?? 0n, a.sharePct ?? 100, a.leverage ?? 5, a.riskAck === true);
        if (op === "settings") value = a.leverage ? settingsValue(a.sharePct ?? 100, a.maxDailyLossPct ?? 20, a.leverage, a.riskAck === true) : settingsValue(a.sharePct ?? 100, a.maxDailyLossPct ?? 20);
        if (op === "withdraw") value = `amount=${usdcBaseUnits(a.amountUsdc ?? "") ?? ""}`;
        return phxAuthMessage(op, needAddr(a.account), a.ts, value, env.network);
      },
      follower: (_: unknown, a: { account: string; auth: any }) => safe(async () => {
        const s = await phxStatus(phxDeps(), { account: a.account, auth: authOf(a.auth) });
        const row = await db.follower.findUnique({ where: { account: a.account } });
        // read for everyone with a Phoenix account: after a stop the money is still there and must stay withdrawable from here
        const raw = await phx().http.traderState(a.account).catch(() => null);
        const w = raw ? phxWithdrawable(raw) : null;
        let value: number | null = (s as { accountValueUsd?: number | null }).accountValueUsd ?? null;
        if (value === null && raw) { try { value = phxBalanceUsd(raw); } catch { value = null; } }
        return { ...s, lastError: row?.lastError ?? null, accountValueUsd: value, withdrawableUsd: w?.freeUsd ?? null, marginUsd: w?.marginUsd ?? null };
      }),
      walletTokens: (_: unknown, a: { account: string }) => safe(() => walletTokens(needAddr(a.account))),
      swapQuote: (_: unknown, a: { inputMint: string; amount: string; slippageBps?: number }) => safe(async () => quoteView(await quote(a.inputMint, a.amount, a.slippageBps ?? 50))),
      activity: (_: unknown, a: { account: string; auth: any }) => safe(async () => {
        await phxAuth(phxDeps(), needAddr(a.account), authOf(a.auth), ["session"]);
        const rows = await db.followerTrade.findMany({ where: { account: a.account }, orderBy: { at: "desc" }, take: 50 });
        return rows.map((r) => ({ ...r, at: r.at.getTime() }));
      }),
    },
    Mutation: {
      startFollow: (_: unknown, a: any, ctx: { request: Request }) => safe(() => phxStart(phxDeps(), { ...a, auth: authOf(a.auth) }, { ip: ctx.request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() })),
      openAccount: (_: unknown, a: any) => safe(() => phxOpening(phxDeps(), { ...a, auth: authOf(a.auth) })),
      openSigned: (_: unknown, a: any) => safe(() => phxOpenSigned(phxDeps(), { ...a, auth: authOf(a.auth) })),
      confirmFollow: (_: unknown, a: any) => safe(async () => {
        const r = await phxConfirm(phxDeps(), { ...a, auth: authOf(a.auth) });
        const bal = await phxDeps().view!.balanceUsd(a.account).catch(() => null);
        if (bal !== null) await db.follower.update({ where: { account: a.account }, data: { startBalanceUsd: bal } }).catch(() => undefined);
        return r;
      }),
      pause: (_: unknown, a: any) => safe(() => phxPause(phxDeps(), { ...a, auth: authOf(a.auth) })),
      resume: (_: unknown, a: any) => safe(() => phxResume(phxDeps(), { ...a, auth: authOf(a.auth) })),
      updateSettings: (_: unknown, a: any) => safe(() => phxSettings(phxDeps(), { ...a, auth: authOf(a.auth) })),
      stopFollow: (_: unknown, a: any) => safe(() => phxStop(phxDeps(), { ...a, auth: authOf(a.auth) })),
      withdraw: (_: unknown, a: any) => safe(async () => {
        // Phoenix itself refuses more than the free money; this says why before the wallet is asked
        const w = await withdrawableOf(needAddr(a.account));
        const want = Number(String(a.amountUsdc ?? "").replace(",", "."));
        if (w && Number.isFinite(want) && want > w.freeUsd + 0.005) {
          throw new FollowError(409, `Only ${w.freeUsd.toFixed(2)} USDC are free to withdraw right now. ${w.marginUsd.toFixed(2)} USDC are held as margin for open trades until they close.`);
        }
        return phxWithdrawTx(phxDeps(), { ...a, auth: authOf(a.auth) });
      }),
      deposit: (_: unknown, a: any) => safe(() => depositMore({ ...a, auth: authOf(a.auth) })),
      buildSwap: (_: unknown, a: { account: string; inputMint: string; amount: string; slippageBps?: number }) => safe(async () => {
        const q = await quote(a.inputMint, a.amount, a.slippageBps ?? 50);
        const tx = await swapTx(needAddr(a.account), q);
        const v = quoteView(q);
        const row = await db.swap.create({ data: { account: a.account, inputMint: a.inputMint, inAmount: q.inAmount, outAmount: q.outAmount, feeBps: v.feeBps } });
        return { id: row.id, tx, quote: v };
      }),
      swapSent: (_: unknown, a: { id: number; account: string; signature: string }) => safe(async () => {
        if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(a.signature)) throw new GraphQLError("invalid transaction signature", { extensions: { code: "BAD_REQUEST" } });
        // only the wallet the swap was built for can record its signature
        const r = await db.swap.updateMany({ where: { id: a.id, account: a.account, signature: null }, data: { signature: a.signature } });
        return r.count === 1;
      }),
      buildPass: (_: unknown, a: { account: string }) => safe(() => buildPass(needAddr(a.account))),
      confirmPass: (_: unknown, a: { account: string; auth: any; signature: string }) => safe(async () => {
        await phxAuth(phxDeps(), needAddr(a.account), authOf(a.auth), ["session"]);
        await confirmPass(a.account, a.signature);
        return feed(a.account, a.auth);
      }),
    },
  }, rules),
});
