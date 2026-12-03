import { beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPair, getAddressFromPublicKey, getBase58Decoder, signBytes } from "@solana/kit";
import { createYoga } from "graphql-yoga";
import { phxAuthMessage } from "../../lib/follow-api-phx";
import { env } from "../../server/env";
import { schema } from "../../server/graphql/schema";
import { allow, resetRateLimits, rateLimit, rules, shield, walletAction, walletSession } from "../../server/graphql/shield";

const req = (ip = "1.1.1.1") => ({ request: new Request("http://x/graphql", { headers: { "x-real-ip": ip } }) });

async function wallet() {
  const kp = await generateKeyPair();
  const account = await getAddressFromPublicKey(kp.publicKey);
  const sign = async (text: string) => getBase58Decoder().decode(await signBytes(kp.privateKey, new TextEncoder().encode(text)));
  return { account: account as string, sign };
}
async function sessionAuth(w: { account: string; sign: (t: string) => Promise<string> }, ts = Date.now()) {
  return { ts, signature: await w.sign(phxAuthMessage("session", w.account, ts, "", env.network)) };
}

const yoga = createYoga({ schema, maskedErrors: true });
async function gql(query: string, variables: Record<string, unknown> = {}, ip = "9.9.9.9") {
  const r = await yoga.fetch("http://x/graphql", { method: "POST", headers: { "content-type": "application/json", "x-real-ip": ip }, body: JSON.stringify({ query, variables }) });
  return (await r.json()) as { data?: unknown; errors?: { message: string; extensions?: { code?: string } }[] };
}

beforeEach(() => resetRateLimits());

describe("shield wiring", () => {
  test("every Query and Mutation field of the schema has a rule, and no rule is orphaned", () => {
    const names = (t: { getFields(): Record<string, unknown> } | null | undefined) => Object.keys(t?.getFields() ?? {}).sort();
    expect(names(schema.getQueryType())).toEqual(Object.keys(rules.Query!).sort());
    expect(names(schema.getMutationType())).toEqual(Object.keys(rules.Mutation!).sort());
  });
  test("a resolver without a rule is refused at start-up", () => {
    expect(() => shield({ Query: { a: () => 1, b: () => 2 } }, { Query: { a: allow } })).toThrow("no rule for Query.b");
  });
  test("a rule without a resolver is refused at start-up", () => {
    expect(() => shield({ Query: { a: () => 1 } }, { Query: { a: allow, gone: allow } })).toThrow("rule without resolver: Query.gone");
  });
});

describe("walletSession", () => {
  test("accepts a fresh session signature of the account's wallet", async () => {
    const w = await wallet();
    await walletSession()({ account: w.account, auth: await sessionAuth(w) }, req(), "Query.follower");
  });
  test("refuses a missing signature, another wallet's signature, an expired one and an action signature", async () => {
    const w = await wallet(), other = await wallet(), rule = walletSession();
    await expect(rule({ account: w.account }, req(), "f")).rejects.toThrow("signature required");
    await expect(rule({ account: w.account, auth: await sessionAuth(other) }, req(), "f")).rejects.toThrow("does not match");
    await expect(rule({ account: w.account, auth: await sessionAuth(w, Date.now() - 2 * 60 * 60_000) }, req(), "f")).rejects.toThrow("expired");
    await expect(rule({ account: w.account, auth: { ...(await sessionAuth(w)), op: "pause" } }, req(), "f")).rejects.toThrow("cannot be used");
  });
  test("refuses an invalid address", async () => {
    await expect(walletSession()({ account: "not-an-address", auth: {} }, req(), "f")).rejects.toThrow("invalid Solana wallet address");
  });
});

describe("walletAction", () => {
  const sig = "5".repeat(88);
  test("lets a fresh signature for the same action through (phxAuth verifies and spends it)", () => {
    const w = "11111111111111111111111111111111";
    expect(() => walletAction("pause")({ account: w, auth: { ts: Date.now(), signature: sig, op: "pause" } }, req(), "f")).not.toThrow();
  });
  test("refuses a signature for another action, a session signature and an expired one", () => {
    const w = "11111111111111111111111111111111", rule = walletAction("withdraw");
    expect(() => rule({ account: w, auth: { ts: Date.now(), signature: sig, op: "pause" } }, req(), "f")).toThrow("cannot be used");
    expect(() => rule({ account: w, auth: { ts: Date.now(), signature: sig } }, req(), "f")).toThrow("cannot be used");
    expect(() => rule({ account: w, auth: { ts: Date.now() - 10 * 60_000, signature: sig, op: "withdraw" } }, req(), "f")).toThrow("expired");
  });
});

describe("rateLimit", () => {
  test("counts per bucket and client IP, and resets after the window", () => {
    let now = 0;
    const rule = rateLimit("t", { max: 2, windowMs: 1000 }, () => now);
    rule({}, req("a"), "f"); rule({}, req("a"), "f");
    expect(() => rule({}, req("a"), "f")).toThrow("Too many requests");
    expect(() => rule({}, req("b"), "f")).not.toThrow();
    now = 1000;
    expect(() => rule({}, req("a"), "f")).not.toThrow();
  });
});

describe("through GraphQL", () => {
  test("signed reads and the formerly open mutations refuse a call without a signature", async () => {
    const a = "11111111111111111111111111111111";
    const cases = [
      `query { follower(account: "${a}", auth: { ts: ${Date.now()}, signature: "x" }) }`,
      `mutation { buildPass(account: "${a}", auth: { ts: ${Date.now()}, signature: "x" }) }`,
      `mutation { swapSent(id: 1, account: "${a}", auth: { ts: ${Date.now()}, signature: "x" }, signature: "y") }`,
    ];
    for (const q of cases) {
      const r = await gql(q);
      expect(r.errors?.[0]?.extensions?.code).toBe("UNAUTHENTICATED");
    }
  });
  test("public reads are rate limited per IP, aliases included", async () => {
    const q = `query { ${Array.from({ length: 241 }, (_, i) => `a${i}: authMessage(op: "session", account: "11111111111111111111111111111111", ts: 1)`).join(" ")} }`;
    const r = await gql(q, {}, "7.7.7.7");
    expect(r.errors?.some((e) => e.extensions?.code === "RATE_LIMITED")).toBe(true);
    const other = await gql(`query { authMessage(op: "session", account: "11111111111111111111111111111111", ts: 1) }`, {}, "8.8.8.8");
    expect(other.errors).toBeUndefined();
  });
});
