/**
 * GraphQL shield: a rule in front of every Query and Mutation field, checked before the resolver runs.
 *
 * - Every root field must have a rule. A field without one is refused at start-up (shield() throws) and, should one
 *   slip through, at run time: new endpoints are closed until someone decides who may call them.
 * - walletSession: the field needs a valid "session" signature of the account's wallet (fully verified here, ed25519).
 * - walletAction(op): the field needs a fresh signature for exactly that action. The signature itself is verified in
 *   lib/follow-api-phx.ts (phxAuth), because it covers the action's values and may be used only ONCE: verifying it
 *   here as well would spend it. This rule turns away missing, malformed, wrong-op and expired signatures early.
 * - rateLimit(bucket): per client IP, in memory (the app runs as one process).
 */
import { GraphQLError, type GraphQLFieldResolver } from "graphql";
import { ACTION_MS, SESSION_MS } from "../../lib/follow-api.js";
import { phxAuthMessage, verifySolMessage } from "../../lib/follow-api-phx.js";
import { env } from "../env.js";

export type ShieldContext = { request: Request };
type Args = Record<string, unknown>;
export type Rule = (args: Args, ctx: ShieldContext, field: string) => void | Promise<void>;
type Resolvers = Record<string, Record<string, unknown> | unknown>;

const SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const ADDR_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const deny = (message: string, code: string, status: number): never => {
  throw new GraphQLError(message, { extensions: { code, status } });
};
const unauthenticated = (message: string) => deny(message, "UNAUTHENTICATED", 401);

// ---------- client IP ----------

/** Railway's edge sets X-Real-IP and appends the caller to X-Forwarded-For; the left part of X-Forwarded-For is the client's to write. */
export function clientIp(req: Request): string {
  const real = req.headers.get("x-real-ip")?.trim();
  if (real) return real;
  const xff = req.headers.get("x-forwarded-for")?.split(",").map((s) => s.trim()).filter(Boolean);
  return xff?.at(-1) ?? "local";
}

// ---------- rules ----------

export const allow: Rule = () => {};

/** Combine rules: all must pass, in order (cheap ones first). */
export const and = (...rules: Rule[]): Rule => async (a, c, f) => { for (const r of rules) await r(a, c, f); };

export type Limit = { max: number; windowMs: number };
const hits = new Map<string, { start: number; count: number }>();

/** At most `max` calls of the bucket per `windowMs` per client IP. Aliases count: each field call is one hit. */
export function rateLimit(bucket: string, limit: Limit, now: () => number = Date.now): Rule {
  return (_a, ctx) => {
    const t = now(), key = `${bucket}:${clientIp(ctx.request)}`;
    if (hits.size > 50_000) for (const [k, v] of hits) if (t - v.start >= limit.windowMs) hits.delete(k);
    const h = hits.get(key);
    if (!h || t - h.start >= limit.windowMs) { hits.set(key, { start: t, count: 1 }); return; }
    if (++h.count > limit.max) deny("Too many requests, please wait a moment and try again.", "RATE_LIMITED", 429);
  };
}
export const resetRateLimits = () => hits.clear();

type AuthArg = { ts?: unknown; signature?: unknown; op?: unknown };
function authShape(a: Args): { account: string; ts: number; signature: string; op: string } {
  const account = a.account, auth = a.auth as AuthArg | undefined;
  if (typeof account !== "string" || !ADDR_RE.test(account)) deny("invalid Solana wallet address", "BAD_REQUEST", 400);
  if (!auth || typeof auth.ts !== "number" || !Number.isFinite(auth.ts) || typeof auth.signature !== "string" || !SIG_RE.test(auth.signature)) unauthenticated("signature required");
  return { account: account as string, ts: auth!.ts as number, signature: auth!.signature as string, op: typeof auth!.op === "string" && auth!.op ? auth!.op : "session" };
}
function fresh(ts: number, windowMs: number, now: number) {
  const age = now - ts;
  if (age > windowMs || age < -60_000) unauthenticated("signature expired, please sign again");
}

/** Verified session signatures (signature -> account, valid until), so polling does not redo ed25519 every time. */
const sessions = new Map<string, { account: string; until: number }>();

export function walletSession(now: () => number = Date.now): Rule {
  return async (a) => {
    const s = authShape(a), t = now();
    if (s.op !== "session") unauthenticated("this signature cannot be used for this action");
    fresh(s.ts, SESSION_MS, t);
    const known = sessions.get(s.signature);
    if (known && known.account === s.account && known.until > t) return;
    if (!(await verifySolMessage(s.account, phxAuthMessage("session", s.account, s.ts, "", env.network), s.signature))) unauthenticated("signature does not match this wallet");
    if (sessions.size > 10_000) for (const [k, v] of sessions) if (v.until <= t) sessions.delete(k);
    sessions.set(s.signature, { account: s.account, until: s.ts + SESSION_MS });
  };
}

/** A single-use action signature for `op` must be present and fresh; phxAuth verifies and spends it. */
export function walletAction(op: string, now: () => number = Date.now): Rule {
  return (a) => {
    const s = authShape(a);
    if (s.op !== op) unauthenticated("this signature cannot be used for this action");
    fresh(s.ts, ACTION_MS, now());
  };
}

// ---------- wiring ----------

export type RuleMap = { Query?: Record<string, Rule>; Mutation?: Record<string, Rule> };
const ROOTS = ["Query", "Mutation"] as const;

/**
 * Wraps the root resolvers with their rules. Throws if a root resolver has no rule or a rule names no resolver,
 * so the rule map and the schema cannot drift apart unnoticed.
 */
export function shield<R extends Resolvers>(resolvers: R, rules: RuleMap): R {
  const out: Resolvers = { ...resolvers };
  for (const root of ROOTS) {
    const fields = (resolvers[root] ?? {}) as Record<string, GraphQLFieldResolver<unknown, ShieldContext>>;
    const ruleFor = rules[root] ?? {};
    const unruled = Object.keys(fields).filter((f) => !ruleFor[f]);
    if (unruled.length) throw new Error(`[shield] no rule for ${unruled.map((f) => `${root}.${f}`).join(", ")}`);
    const orphan = Object.keys(ruleFor).filter((f) => !fields[f]);
    if (orphan.length) throw new Error(`[shield] rule without resolver: ${orphan.map((f) => `${root}.${f}`).join(", ")}`);
    out[root] = Object.fromEntries(Object.entries(fields).map(([name, resolve]) => [name, async (src: unknown, args: Args, ctx: ShieldContext, info: Parameters<GraphQLFieldResolver<unknown, ShieldContext>>[3]) => {
      const rule = ruleFor[name];
      if (!rule) deny("Not allowed.", "FORBIDDEN", 403);
      await rule!(args, ctx, `${root}.${name}`);
      return resolve(src, args, ctx, info);
    }]));
  }
  return out as R;
}

// ---------- the app's rules ----------

const MIN = 60_000;
const read = rateLimit("read", { max: 240, windowMs: MIN });            // page loads and polling
const external = rateLimit("external", { max: 60, windowMs: MIN });     // proxied to Helius / Jupiter (paid, rate limited upstream)
const signedRead = rateLimit("signed-read", { max: 120, windowMs: MIN });
const write = rateLimit("write", { max: 20, windowMs: MIN });           // builds transactions, writes the database
const session = walletSession();

export const rules: RuleMap = {
  Query: {
    config: read,
    performance: read,
    feed: read,                       // public; the optional session only unlocks the pass content (checked in the resolver)
    authMessage: read,
    walletTokens: external,
    swapQuote: external,
    follower: and(signedRead, session),
    activity: and(signedRead, session),
  },
  Mutation: {
    startFollow: and(write, walletAction("start")),
    pause: and(write, walletAction("pause")),
    resume: and(write, walletAction("resume")),
    updateSettings: and(write, walletAction("settings")),
    stopFollow: and(write, walletAction("stop")),
    withdraw: and(write, walletAction("withdraw")),
    openAccount: and(write, session),
    openSigned: and(write, session),
    confirmFollow: and(write, session),
    deposit: and(write, session),
    buildSwap: and(write, session),
    swapSent: and(write, session),
    buildPass: and(write, session),
    confirmPass: and(write, session),
  },
};
