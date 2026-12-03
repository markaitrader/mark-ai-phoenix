import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AccountRole, generateKeyPairSigner, getBase58Decoder, getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder, signBytes,
  type Instruction, type KeyPairSigner,
} from "@solana/kit";
import {
  PHX_ONBOARD_MIN_SOL, PHX_OPENING_LAMPORTS, PHX_ONBOARD_CUSTOMER_SOL, isPhoenixRequest, phxAuthMessage, phxRoute, phxStartValue, type PhxDeps, type PhxTxBuilder,
} from "../lib/follow-api-phx.js";
import { PHX_MIN_DEPOSIT_USDC, PhxOnboardRefused, PhxWalletChangedTx, SOLANA_TX_MAX_BYTES, usdcBaseUnits } from "../lib/phx-tx.js";
import { memPhxStore } from "../lib/follow-memstore.js";
import { FULL_GROUP_TEXT } from "../lib/follow-api.js";
import { PHX_CONSENT_VERSION, decryptKey, encryptKey } from "../lib/followers.js";
import { PHX_REVOKED_MSG, type PhxPort } from "../lib/phxexec-io.js";

const MASTER = "cd".repeat(32);
const T0 = Date.parse("2026-11-28T12:00:00Z");
const SYSTEM = "11111111111111111111111111111111";
const PHOENIX_PROG = "PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY";

const CONSENT = { version: PHX_CONSENT_VERSION, feePerFill: true, noOnchainFeeCap: true, notUsOrSanctioned: true, freshAccount: true, ownPositionsSkipped: true };

/** an instruction whose data is `size` bytes: lets a test make the deposit small or large, the real compiled size is measured */
const ix = (owner: string, size: number, tag: number, extra: string[] = []): Instruction => ({
  programAddress: PHOENIX_PROG as never,
  accounts: [{ address: owner as never, role: AccountRole.WRITABLE_SIGNER }, ...extra.map((a) => ({ address: a as never, role: AccountRole.READONLY }))],
  data: new Uint8Array(size).fill(tag),
});

async function world(opts: { max?: number; allow?: string[]; open?: boolean; perIp?: number; perDay?: number } = {}) {
  const customer = await generateKeyPairSigner();
  const feePayer = await generateKeyPairSigner();
  const blockhash = (await generateKeyPairSigner()).address;
  const store = memPhxStore();
  const st = {
    now: T0, authority: new Map<string, string | undefined>(), feeSol: 1, walletSol: 1 as number | "throw", paQueue: [] as (string | undefined)[], slept: [] as number[], notActivated: new Set<string>(), onboardRefused: false, onboardThrows: false, walletUsdc: 1000_000_000n, equity: 0,
    depositSize: 200, delegateSize: 40, payments: new Map<string, { from: string; to: string; lamports: number; failed: boolean; blockTimeMs: number | null }>(), sent: [] as { owner: string; signers: string[] }[], built: [] as string[], notes: [] as string[],
    sendLands: true, port: undefined as FakePort | undefined, portCalls: 0, portBusy: false, order: [] as string[], marksDuringStop: [] as string[],
  };
  const tx: PhxTxBuilder = {
    latestBlockhash: async () => ({ blockhash, lastValidBlockHeight: 1000n }),
    depositIxs: async (owner, amount) => { st.built.push(`deposit:${amount}`); return [ix(owner, st.depositSize, 1), ix(owner, st.depositSize, 2)]; },
    delegateIxs: async (owner, pa) => { st.built.push(`delegate:${pa}`); st.order.push(`delegate:${pa}`); return [ix(owner, st.delegateSize, 3, [pa])]; },
    withdrawIxs: async (owner, amount) => { st.built.push(`withdraw:${amount}`); return [ix(owner, 60, 4)]; },
    // Phoenix's public onboarding API, paid by Mark's fee payer: recorded in st.sent (signers = who signed here, never the customer)
    onboard: async (p) => {
      if (st.onboardRefused) throw new PhxOnboardRefused("Phoenix onboarding refused before sending: test");
      st.sent.push({ owner: p.owner, signers: [p.payer.address] });
      if (st.onboardThrows) throw new Error("blockhash not found");
      if (st.sendLands) { if (!st.authority.get(p.owner)) st.authority.set(p.owner, p.owner); st.notActivated.delete(p.owner); }
      return "sig1";
    },
    activated: async (owner) => (st.authority.get(owner) === undefined ? undefined : !st.notActivated.has(owner)),
    walletUsdc: async () => st.walletUsdc,
    equityUsd: async () => st.equity,
  };
  const d: PhxDeps = {
    store,
    rpc: {
      positionAuthorityOf: async (t) => (st.paQueue.length ? st.paQueue.shift() : st.authority.get(t)),
      solBalance: async (a) => { if (a === feePayer.address) return st.feeSol; if (st.walletSol === "throw") throw new Error("RPC 503"); return st.walletSol; },
      // the customer's payment for his opening, as the chain shows it (st.payments: signature -> what landed)
      paidTo: async (sig, to) => { const p = st.payments.get(sig); return p ? { ...p, lamports: p.to === to ? p.lamports : 0 } : null; },
    },
    tx,
    feePayer: async () => feePayer,
    newMarkKey: () => newKey(),
    encrypt: (p, a) => encryptKey(p, a, MASTER),
    withPort: async (_account, fn) => {
      st.portCalls++;
      if (st.portBusy) throw new Error("busy: another run is handling this customer");
      const row = await store.get(customer.address);
      return fn(st.port as unknown as PhxPort, row?.entered ?? {});
    },
    now: () => st.now, sleep: async (ms) => { st.slept.push(ms); }, settleMs: 0, hashIp: (ip) => `h-${ip}`,
    notifyOwner: async (h) => { st.notes.push(h); },
    allowList: opts.allow ? async () => opts.allow : undefined,
    cfg: { open: opts.open ?? true, network: "mainnet", maxFollowers: opts.max ?? 10, leverages: [5, 7, 10], onboardPerIpDay: opts.perIp, onboardPerDay: opts.perDay },
  };
  const sign = async (op: string, ts: number, value = "", who: KeyPairSigner = customer, account = customer.address) =>
    ({ op, ts, signature: getBase58Decoder().decode(await signBytes(who.keyPair.privateKey, new TextEncoder().encode(phxAuthMessage(op as never, account, ts, value, "mainnet")))) });
  const call = (body: Record<string, unknown>) => phxRoute(d, "POST", { exchange: "phoenix", account: customer.address, ...body });
  return { d, st, store, customer, feePayer, sign, call };
}
let keyN = 0;
function newKey() {
  // a fixed-format stand-in for Mark's per-customer key (the real one is a fresh ed25519 key)
  keyN++;
  const addr = ["9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T", "7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj", "8Tz4dcYcWVcBCE3vNqVxaMJ2rwJhCPBFJ1QnUP5y2fYv"][keyN % 4]!;
  return { secretB58: `secret-${keyN}`, address: addr };
}

type FakePort = { net: number; oidsLeft: number; waiting: string[]; applied: string[]; revoked: boolean };
function fakePort(w: Awaited<ReturnType<typeof world>>, p: Partial<FakePort> = {}): FakePort {
  const f: FakePort = { net: 0, oidsLeft: 0, waiting: [], applied: [], revoked: false, ...p };
  const port = {
    oids: { get size() { return f.oidsLeft; }, has: () => false },
    nowMs: () => w.st.now,
    sweepOrphans: async () => [],
    cancelsWaiting: () => [...f.waiting],
    markPart: async () => ({ coin: "SOL", net: f.net, dir: 1 as const }),
    state: async (coin: string) => ({ position: f.net > 0 ? { coin, szi: f.net } : null, orders: [] }),
    mid: async () => 100,
    apply: async (actions: { type: string; coin: string }[]) => {
      if (f.revoked) throw new Error(PHX_REVOKED_MSG);
      for (const a of actions) { f.applied.push(`${a.type}:${a.coin}`); w.st.order.push(`${a.type}:${a.coin}`); if (a.type === "close") f.net = 0; }
      return [];
    },
    callOf: () => undefined, realIdOf: () => undefined,
  };
  w.st.port = port as unknown as FakePort;
  return f;
}

const decodeTx = (b64: string) => {
  const t = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
  const m = getCompiledTransactionMessageDecoder().decode(t.messageBytes);
  return { signers: Object.keys(t.signatures), sigs: Object.values(t.signatures), bytes: getBase64Encoder().encode(b64).length, feePayer: m.staticAccounts[0] };
};

/** no row that could trade or that holds a key: nothing, or a row that stepped back (revoked, key deleted) */
function noLiveRow(w: Awaited<ReturnType<typeof world>>) {
  const r = w.store.rows.get(w.customer.address);
  assert.ok(!r || (r.status === "revoked" && r.agent_key_enc === ""), JSON.stringify(r));
}
let paySeq = 0;
/** the customer pays what start asked for (the payment "lands" as asked, unless `how` changes it) and the page calls "opening" with its signature */
async function payAndOpen(w: Awaited<ReturnType<typeof world>>, who: KeyPairSigner, startAnswer: { status: number; body: unknown }, amount = "25", how: Partial<{ from: string; lamports: number; failed: boolean; blockTimeMs: number | null; land: boolean }> = {}) {
  const pay = (startAnswer.body as any)?.pay;
  if (startAnswer.status !== 200 || !pay) return startAnswer;
  const sig = String(++paySeq).replace(/0/g, "A").padStart(6, "Z") + "5".repeat(82);          // base58 only (no 0)
  if (how.land !== false) w.st.payments.set(sig, { from: how.from ?? who.address, to: pay.to, lamports: how.lamports ?? pay.lamports, failed: how.failed ?? false, blockTimeMs: how.blockTimeMs === undefined ? w.st.now : how.blockTimeMs });
  return phxRoute(w.d, "POST", { exchange: "phoenix", account: who.address, op: "opening", paid: sig, amountUsdc: amount, auth: await w.sign("session", w.st.now, "", who, who.address) });
}
async function startOnly(w: Awaited<ReturnType<typeof world>>, who: KeyPairSigner, ip: string, ts = w.st.now, amount = "25") {
  return phxRoute(w.d, "POST", { exchange: "phoenix", account: who.address, op: "start", amountUsdc: amount, consent: CONSENT, auth: await w.sign("start", ts, phxStartValue(amount === "" ? 0n : usdcBaseUnits(amount)!, 100, 5, false), who, who.address) }, { ip });
}
/** a whole start as the page does it: start, and when asked, the payment for the opening and "opening" */
async function startAs(w: Awaited<ReturnType<typeof world>>, who: KeyPairSigner, ip: string, ts = w.st.now, amount = "25") {
  return payAndOpen(w, who, await startOnly(w, who, ip, ts, amount), amount);
}

async function signedUp(w: Awaited<ReturnType<typeof world>>, amount = "25") {
  const ts = w.st.now;
  const r0 = await w.call({ op: "start", amountUsdc: amount, consent: CONSENT, auth: await w.sign("start", ts, phxStartValue(usdcBaseUnits(amount)!, 100, 5, false)) });
  const r = await payAndOpen(w, w.customer, r0, amount);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body as { txs: string[]; kinds: string[]; markKey: string };
}

// ---------- sign-in ----------

test("phoenix: a bad signature is refused with 401", async () => {
  const w = await world();
  const other = await generateKeyPairSigner();
  const r = await w.call({ op: "status", auth: await w.sign("session", T0, "", other) });          // signed by another wallet
  assert.equal(r.status, 401);
  const r2 = await w.call({ op: "status", auth: { op: "session", ts: T0, signature: "not-a-signature" } });
  assert.equal(r2.status, 401);
});

test("phoenix: the message names Solana and keeps the account's exact case", () => {
  const m = phxAuthMessage("session", "AbCdEf", 1, "", "mainnet");
  assert.match(m, /^Mark follow\nSite: markaitrader\.com\nChain: Solana\nNetwork: mainnet\nAction: session\nAccount: AbCdEf\nIssued: 1$/);
});

test("phoenix: a session lasts one hour, an action signature 5 minutes", async () => {
  const w = await world();
  const s = await w.sign("session", T0);
  w.st.now = T0 + 30 * 60_000;
  assert.equal((await w.call({ op: "status", auth: s })).status, 200);
  w.st.now = T0 + 61 * 60_000;
  assert.equal((await w.call({ op: "status", auth: s })).status, 401);
  // start needs a fresh signature: 6 minutes old is refused, before anything is checked or built
  w.st.now = T0;
  const old = await w.sign("start", T0 - 6 * 60_000, phxStartValue(25_000_000n, 100, 5, false));
  const r = await w.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: old });
  assert.equal(r.status, 401);
  assert.equal(w.st.built.length, 0);
  assert.equal(w.store.rows.size, 0);
});

test("phoenix: a session signature cannot start, and a used action signature is refused the second time", async () => {
  const w = await world();
  const r = await w.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w.sign("session", T0) });
  assert.equal(r.status, 401);
  await signedUp(w);
  w.st.authority.set(w.customer.address, w.customer.address);
  const auth = await w.sign("pause", T0);
  // pause needs an active row: activate first
  const row = (await w.store.get(w.customer.address))!;
  w.st.authority.set(w.customer.address, row.agent_address);
  assert.equal((await w.call({ op: "confirm", auth: await w.sign("session", T0) })).status, 200);
  assert.equal((await w.call({ op: "pause", auth })).status, 200);
  const again = await w.call({ op: "pause", auth });
  assert.equal(again.status, 401);
  assert.match((again.body as any).error, /already used/);
});

// ---------- start ----------

test("phoenix start: refused without the US / sanctions checkbox, nothing onboarded or saved", async () => {
  const w = await world();
  const r = await w.call({ op: "start", amountUsdc: "25", consent: { ...CONSENT, notUsOrSanctioned: false }, auth: await w.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
  assert.equal(r.status, 403);
  assert.match((r.body as any).error, /US persons/);
  assert.equal(w.st.sent.length, 0);
  assert.equal(w.store.rows.size, 0);
  const r2 = await w.call({ op: "start", amountUsdc: "25", consent: { ...CONSENT, version: "old" }, auth: await w.sign("start", T0 + 1, phxStartValue(25_000_000n, 100, 5, false)) });
  assert.equal(r2.status, 400);
  const r3 = await w.call({ op: "start", amountUsdc: "25", consent: { ...CONSENT, noOnchainFeeCap: undefined }, auth: await w.sign("start", T0 + 2, phxStartValue(25_000_000n, 100, 5, false)) });
  assert.equal(r3.status, 400);
  assert.equal(w.store.rows.size, 0);
});

test("phoenix start: one transaction (deposit + delegate) when it fits, signed by the customer only, Mark's key is the new authority", async () => {
  const w = await world();
  const out = await signedUp(w);
  assert.equal(out.txs.length, 1);
  assert.deepEqual(out.kinds, ["deposit+delegate"]);
  const t = decodeTx(out.txs[0]!);
  assert.ok(t.bytes <= SOLANA_TX_MAX_BYTES);
  assert.deepEqual(t.signers, [w.customer.address]);              // only the customer signs; the server signed nothing
  assert.ok(t.sigs.every((s) => s === null || s.every((b) => b === 0)));
  assert.equal(t.feePayer, w.customer.address);
  const row = (await w.store.get(w.customer.address))!;
  assert.equal(row.status, "pending");
  assert.equal((row as any).exchange, "phoenix");
  assert.equal(row.agent_address, out.markKey);
  assert.equal(row.consent_version, PHX_CONSENT_VERSION);
  assert.equal(decryptKey(row.agent_key_enc, w.customer.address, MASTER).startsWith("secret-"), true);
  assert.deepEqual(w.st.built, [`deposit:25000000`, `delegate:${out.markKey}`]);
});

test("phoenix start: deposit + delegate too big for one transaction -> two, in the order [deposit, delegate] (real compiled size)", async () => {
  const w = await world();
  w.st.depositSize = 500; w.st.delegateSize = 400;            // together > 1232 bytes, each alone fits
  const out = await signedUp(w);
  assert.equal(out.txs.length, 2);
  assert.deepEqual(out.kinds, ["deposit", "delegate"]);
  const [a, b] = out.txs.map(decodeTx);
  assert.ok(a!.bytes <= SOLANA_TX_MAX_BYTES && b!.bytes <= SOLANA_TX_MAX_BYTES);
  assert.ok(a!.bytes > b!.bytes);                              // the first one is the deposit (two big instructions)
  for (const t of [a!, b!]) assert.deepEqual(t.signers, [w.customer.address]);
});

test("phoenix start: a deposit that cannot fit even alone is refused, nothing saved", async () => {
  const w = await world();
  w.st.depositSize = 700;
  w.st.authority.set(w.customer.address, w.customer.address);           // an account that takes deposits already: start builds the transactions itself
  const r = await w.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
  assert.equal(r.status, 500);
  noLiveRow(w);
});

test("phoenix start: amounts are USDC with 6 decimals, at least the minimum, finite and positive", async () => {
  assert.equal(usdcBaseUnits("20"), 20_000_000n);
  assert.equal(usdcBaseUnits("20.123456"), 20_123_456n);
  assert.equal(usdcBaseUnits(25.5), 25_500_000n);
  assert.equal(usdcBaseUnits("20.1234567"), undefined);
  assert.equal(usdcBaseUnits("-5"), undefined);
  assert.equal(usdcBaseUnits(Number.NaN), undefined);
  assert.equal(usdcBaseUnits(Infinity), undefined);
  assert.equal(usdcBaseUnits("1e3"), undefined);
  assert.equal(PHX_MIN_DEPOSIT_USDC, 20);
  const w = await world();
  for (const [i, amount] of ["19.99", "-25", "abc", "1e9"].entries()) {
    const r = await w.call({ op: "start", amountUsdc: amount, consent: CONSENT, auth: await w.sign("start", T0 + i, `amount=${amount}`) });
    assert.equal(r.status, 400, amount);
  }
  const w20 = await world();
  const twenty = await w20.call({ op: "start", amountUsdc: "20", consent: CONSENT, auth: await w20.sign("start", T0, phxStartValue(20_000_000n, 100, 5, false)) });
  assert.equal(twenty.status, 200, "20 USDC is enough (owner 01.12.)");
  assert.equal(w.store.rows.size, 0);
});

test("phoenix start: the signed text names the amount, a copy cannot be used for another amount", async () => {
  const w = await world();
  const r = await w.call({ op: "start", amountUsdc: "500", consent: CONSENT, auth: await w.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
  assert.equal(r.status, 401);
});

test("phoenix start: no Phoenix account yet -> the customer pays the opening to Mark's fee payer (his only transaction), then Mark opens it and he gets his transactions", async () => {
  const w = await world();
  const r = await w.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const b = r.body as any;
  assert.deepEqual(b.txs, []);
  assert.equal(b.pay.to, w.feePayer.address);
  assert.equal(b.pay.lamports, PHX_OPENING_LAMPORTS);
  const t = decodeTx(b.pay.tx);
  assert.deepEqual(t.signers, [w.customer.address], "only the customer signs his payment");
  assert.equal(t.feePayer, w.customer.address);
  assert.equal(w.st.sent.length, 0, "nothing opened before the payment landed");
  const r2 = await payAndOpen(w, w.customer, r);
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.deepEqual(w.st.sent, [{ owner: w.customer.address, signers: [w.feePayer.address] }]);
  assert.equal((r2.body as any).onboarded, true);
  assert.equal((r2.body as any).txs.length, 1, "then his deposit + Mark's permission");
  assert.equal((r2.body as any).markKey, b.markKey);
});

test("phoenix opening: a payment that is missing, failed, from another wallet, too small or too old opens nothing", async () => {
  const cases: [Parameters<typeof payAndOpen>[4], number, RegExp][] = [
    [{ land: false }, 409, /not confirmed yet/],
    [{ failed: true }, 400, /did not go through/],
    [{ from: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" }, 400, /not the payment/],
    [{ lamports: PHX_OPENING_LAMPORTS - 1 }, 400, /not the payment/],
    [{ blockTimeMs: T0 - 3 * 3600_000 }, 400, /too old/],
  ];
  for (const [how, status, re] of cases) {
    const w = await world();
    const r = await w.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
    const r2 = await payAndOpen(w, w.customer, r, "25", how);
    assert.equal(r2.status, status, JSON.stringify(how));
    assert.match((r2.body as any).error, re);
    assert.equal(w.st.sent.length, 0, "nothing opened");
  }
  const w = await world();                                              // no pending start: nothing to open
  const none = await w.call({ op: "opening", paid: "5".repeat(88), amountUsdc: "25", auth: await w.sign("session", T0) });
  assert.equal(none.status, 400);
});

test("phoenix start: Mark could not open the account even with the payment -> refused before any payment; Phoenix refusing after a payment tells the owner to open or refund", async () => {
  const w = await world();
  w.st.feeSol = 0.001;                                                  // 0.001 + the customer's 0.03 is still below what an opening needs
  const r = await w.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
  assert.equal(r.status, 503);
  assert.match((r.body as any).error, /nothing was paid/i);
  assert.equal((r.body as any).pay, undefined);
  noLiveRow(w);
  assert.equal(w.store.slots.size, 0, "the day's slot was given back");
  const w2 = await world();
  w2.st.onboardRefused = true;
  const r2 = await startAs(w2, w2.customer, "1.1.1.1");
  assert.equal(r2.status, 503);
  assert.match((r2.body as any).error, /not lost/);
  assert.ok(w2.st.notes.some((n) => /erstatten/.test(n)), "the owner is told the customer paid");
  assert.equal(w2.st.sent.length, 0);
});

test("phoenix start: an existing Phoenix account is not onboarded again", async () => {
  const w = await world();
  w.st.authority.set(w.customer.address, w.customer.address);
  await signedUp(w);
  assert.equal(w.st.sent.length, 0);
});

test("phoenix start: the wallet must hold the USDC it deposits", async () => {
  const w = await world();
  w.st.walletUsdc = 10_000_000n;
  const r = await w.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
  assert.equal(r.status, 400);
  assert.equal(w.st.sent.length, 0);
});

test("phoenix start: PHOENIX_MAX reached -> the same 'first group is full' words as Hyperliquid", async () => {
  const w = await world({ max: 1 });
  const other = await generateKeyPairSigner();
  await w.store.savePending({ account: other.address, agent_address: "x", agent_key_enc: "y", share_pct: 100, leverage: 5, leverage_ack_at: null, consent_version: PHX_CONSENT_VERSION, consent_at: null, nonce: T0 }, new Date(T0).toISOString(), null);
  await w.store.update(other.address, { status: "active" });
  const r = await w.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
  assert.equal(r.status, 503);
  assert.equal((r.body as any).error, FULL_GROUP_TEXT);
  assert.match(FULL_GROUP_TEXT, /first group/);
  assert.equal(w.st.sent.length, 0);
});

test("phoenix start: the invite list compares Solana addresses case-sensitively", async () => {
  const probe = await generateKeyPairSigner();
  const w = await world({ allow: [probe.address] });
  const r = await w.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
  assert.equal(r.status, 403);
  const w3 = await world({ allow: [] });
  w3.d.allowList = async () => [w3.customer.address.toLowerCase(), w3.customer.address.toUpperCase()];     // other spellings are other keys
  const r3 = await w3.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w3.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
  assert.equal(r3.status, 403);
  const w4 = await world({ allow: [] });
  w4.d.allowList = async () => [w4.customer.address];                 // exactly as it is: in
  await signedUp(w4);
});

// ---------- confirm ----------

test("phoenix confirm: the on-chain authority is not Mark's key -> stays pending; Mark's key -> active", async () => {
  const w = await world();
  const out = await signedUp(w);
  w.st.authority.set(w.customer.address, w.customer.address);       // the delegate did not land
  const r = await w.call({ op: "confirm", auth: await w.sign("session", T0) });
  assert.equal(r.status, 409);
  assert.equal((await w.store.get(w.customer.address))!.status, "pending");
  w.st.authority.set(w.customer.address, out.markKey);
  const r2 = await w.call({ op: "confirm", auth: await w.sign("session", T0) });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  const row = (await w.store.get(w.customer.address))!;
  assert.equal(row.status, "active");
  assert.equal(row.consent_version, PHX_CONSENT_VERSION);
  assert.ok(row.consent_at);
});

// ---------- stop ----------

async function activeCustomer(w: Awaited<ReturnType<typeof world>>) {
  const out = await signedUp(w);
  w.st.authority.set(w.customer.address, out.markKey);
  assert.equal((await w.call({ op: "confirm", auth: await w.sign("session", T0) })).status, 200);
  await w.store.update(w.customer.address, { entered: { "42": 1.5 }, phx_state: { registry: [{ realId: "cond:SOL:csl-0-1-lt:sl:1", callId: 42, absentReads: 0 }] } });
  return out;
}

test("phoenix stop: Mark's coins are closed BEFORE the revoke transaction is returned; the revoke names the customer's own wallet", async () => {
  const w = await world();
  const out = await activeCustomer(w);
  const p = fakePort(w, { net: 1.5 });
  w.st.order.length = 0;
  const r = await w.call({ op: "stop", auth: await w.sign("stop", T0) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const b = r.body as any;
  assert.deepEqual(p.applied, ["close:SOL"]);
  assert.deepEqual(w.st.order, ["close:SOL", `delegate:${w.customer.address}`]);           // closed first, then the revoke was built
  assert.equal(b.txs.length, 1);
  assert.deepEqual(decodeTx(b.txs[0]).signers, [w.customer.address]);
  assert.equal(b.finished, false);
  const row = (await w.store.get(w.customer.address))!;
  assert.equal(row.status, "paused");                                // nothing new while stopping
  assert.ok(row.agent_key_enc);                                      // the key stays until the chain shows the revoke
  assert.equal(row.agent_address, out.markKey);
  // the revoke landed: the next stop finishes, deletes the key and the stored state
  w.st.authority.set(w.customer.address, w.customer.address);
  const r2 = await w.call({ op: "stop", auth: await w.sign("stop", T0 + 1) });
  assert.equal(r2.status, 200);
  assert.equal((r2.body as any).finished, true);
  const done = (await w.store.get(w.customer.address))!;
  assert.equal(done.status, "revoked");
  assert.equal(done.agent_key_enc, "");
  assert.deepEqual((done as any).phx_state, {});
});

test("phoenix stop: not flat, Mark's order ids left or a cancel waiting -> no revoke transaction, everything kept, try again", async () => {
  for (const p of [{ net: 1.5, revoked: false, stuck: true }, { oidsLeft: 1 }, { waiting: ["SOL"] }] as const) {
    const w = await world();
    await activeCustomer(w);
    const port = fakePort(w, { net: "net" in p ? p.net : 0, oidsLeft: "oidsLeft" in p ? p.oidsLeft : 0, waiting: "waiting" in p ? [...(p.waiting as readonly string[])] : [] });
    void port;
    if ("stuck" in p) (w.st.port as any).apply = async () => { throw new Error("rpc down"); };
    const r = await w.call({ op: "stop", auth: await w.sign("stop", T0) });
    assert.equal(r.status, 200);
    const b = r.body as any;
    assert.equal(b.retry, true, JSON.stringify(b));
    assert.deepEqual(b.txs, []);
    assert.match(b.text, /try again in a minute/i);
    assert.ok(!w.st.order.some((o) => o === `delegate:${w.customer.address}`));
    const row = (await w.store.get(w.customer.address))!;
    assert.ok(row.agent_key_enc);
    assert.notDeepEqual((row as any).phx_state, {});
  }
});

test("phoenix stop: another run holds the customer -> not finished, nothing changed but the pause", async () => {
  const w = await world();
  await activeCustomer(w);
  fakePort(w);
  w.st.portBusy = true;
  const r = await w.call({ op: "stop", auth: await w.sign("stop", T0) });
  assert.equal((r.body as any).retry, true);
  assert.deepEqual((r.body as any).txs, []);
  assert.ok((await w.store.get(w.customer.address))!.agent_key_enc);
});

test("phoenix stop: permission taken away in the Phoenix app while Mark still had a part open -> revoked, but the key and state are kept", async () => {
  const w = await world();
  await activeCustomer(w);
  fakePort(w, { net: 1.5, revoked: true });
  w.st.authority.set(w.customer.address, w.customer.address);
  const r = await w.call({ op: "stop", auth: await w.sign("stop", T0) });
  assert.equal(r.status, 200);
  assert.equal((r.body as any).leftover, true);
  const row = (await w.store.get(w.customer.address))!;
  assert.equal(row.status, "revoked");
  assert.ok(row.agent_key_enc);
  assert.notDeepEqual((row as any).phx_state, {});
});

test("phoenix start: refused while Mark still has order ids of an earlier follow on the account", async () => {
  const w = await world();
  w.store.oidsLeft.set(w.customer.address, 2);
  const r = await w.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
  assert.equal(r.status, 409);
  assert.equal(w.store.rows.size, 0);
});

// ---------- withdraw, settings ----------

test("phoenix withdraw: an unsigned WithdrawFunds for the customer's own wallet, the customer is the only signer", async () => {
  const w = await world();
  w.st.authority.set(w.customer.address, w.customer.address);
  const r = await w.call({ op: "withdraw", amountUsdc: "12.5", auth: await w.sign("withdraw", T0, "amount=12500000") });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(w.st.built, ["withdraw:12500000"]);
  assert.deepEqual(decodeTx((r.body as any).txs[0]).signers, [w.customer.address]);
  const bad = await w.call({ op: "withdraw", amountUsdc: "-1", auth: await w.sign("withdraw", T0 + 1, "amount=-1") });
  assert.equal(bad.status, 400);
});

test("phoenix settings / pause / resume mirror Hyperliquid's rules", async () => {
  const w = await world();
  await activeCustomer(w);
  const s = await w.call({ op: "settings", sharePct: 50, maxDailyLossPct: 10, auth: await w.sign("settings", T0, "share=50;loss=10") });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const row = (await w.store.get(w.customer.address))!;
  assert.equal(row.share_pct, 50);
  assert.equal(row.max_daily_loss_pct, 10);
  assert.equal((await w.call({ op: "pause", auth: await w.sign("pause", T0 + 1) })).status, 200);
  assert.equal((await w.store.get(w.customer.address))!.status, "paused");
  assert.equal((await w.call({ op: "resume", auth: await w.sign("resume", T0 + 2) })).status, 200);
  assert.equal((await w.store.get(w.customer.address))!.status, "active");
  // resume after the permission was taken away on chain: refused
  await w.call({ op: "pause", auth: await w.sign("pause", T0 + 3) });
  w.st.authority.set(w.customer.address, w.customer.address);
  assert.equal((await w.call({ op: "resume", auth: await w.sign("resume", T0 + 4) })).status, 409);
});

// ---------- settings that could never trade (owner 01.12.) ----------

const NEVER = /Mark would never trade with these settings/;
async function startWith(w: Awaited<ReturnType<typeof world>>, amount: string, share: number, lev = 5) {
  const base = amount === "" ? 0n : usdcBaseUnits(amount)!;
  return w.call({ op: "start", ...(amount === "" ? {} : { amountUsdc: amount }), sharePct: share, leverage: lev, ...(lev > 5 ? { riskAck: true } : {}), consent: CONSENT, auth: await w.sign("start", T0, phxStartValue(base, share, lev, lev > 5)) });
}

test("phoenix start: a share that leaves Mark too little to ever trade is refused before anything is saved, opened or built", async () => {
  const w = await world();
  const r = await startWith(w, "20", 50);
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal((r.body as any).error, "Mark would never trade with these settings: at 5x he needs at least 11 USDC to work with, these settings give him 10 USDC. Raise the share or deposit more.");
  assert.equal(w.store.rows.size, 0);
  assert.equal(w.st.sent.length, 0);
  assert.equal(w.st.built.length, 0);
});

test("phoenix start: just enough share is accepted, and a higher leverage needs less", async () => {
  const w = await world();
  assert.equal((await startWith(w, "20", 55)).status, 200);
  const w7 = await world();
  const r = await startWith(w7, "20", 40, 7);
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test("phoenix start: money already on the Phoenix account counts together with the deposit", async () => {
  const w = await world();
  w.st.authority.set(w.customer.address, w.customer.address);
  w.st.equity = 100;
  const r = await startWith(w, "20", 20);
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test("phoenix start: without a new deposit the money on the account decides", async () => {
  const w = await world();
  w.st.authority.set(w.customer.address, w.customer.address);
  w.st.equity = 25;
  const r = await startWith(w, "", 40);
  assert.equal(r.status, 400);
  assert.match((r.body as any).error, NEVER);
  assert.equal(w.store.rows.size, 0);
});

async function settingsWith(w: Awaited<ReturnType<typeof world>>, ts: number, share: number, loss = 20) {
  return w.call({ op: "settings", sharePct: share, maxDailyLossPct: loss, auth: await w.sign("settings", ts, `share=${share};loss=${loss}`) });
}

test("phoenix settings: lowering the share so far that Mark could never trade is refused, nothing changed", async () => {
  const w = await world();
  await activeCustomer(w);
  w.st.equity = 20;
  const r = await settingsWith(w, T0, 50);
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.match((r.body as any).error, NEVER);
  assert.equal((await w.store.get(w.customer.address))!.share_pct, 100);
  assert.equal((await settingsWith(w, T0 + 1, 60)).status, 200);
});

test("phoenix settings: a change that does not shrink Mark's trades is never blocked, and an unreadable or empty balance blocks nothing", async () => {
  const w = await world();
  await activeCustomer(w);
  w.st.equity = 200;
  assert.equal((await settingsWith(w, T0, 4)).status, 400, "4 % of 200 USDC is 8 USDC");
  assert.equal((await settingsWith(w, T0 + 1, 10)).status, 200);
  w.st.equity = 10;
  assert.equal((await settingsWith(w, T0 + 2, 10, 15)).status, 200, "only the daily loss limit changes");
  assert.equal((await settingsWith(w, T0 + 3, 48)).status, 200, "a bigger share is a step forward");
  w.st.equity = 0;
  assert.equal((await settingsWith(w, T0 + 4, 30)).status, 200, "nothing deposited yet");
  w.d.tx.equityUsd = async () => { throw new Error("Phoenix API 503"); };
  assert.equal((await settingsWith(w, T0 + 5, 5)).status, 200, "unreadable: the customer's change goes through");
});

// ---------- routing ----------

test("phoenix routing: only requests that say exchange=phoenix go to the Phoenix handlers", () => {
  assert.equal(isPhoenixRequest({ body: { exchange: "phoenix" } }), true);
  assert.equal(isPhoenixRequest({ query: { exchange: "phoenix" } }), true);
  assert.equal(isPhoenixRequest({ body: { op: "start" } }), false);
  assert.equal(isPhoenixRequest({ body: { exchange: "Phoenix" } }), false);
  assert.equal(isPhoenixRequest({}), false);
});

test("phoenix public config names the fee, the minimum and the consent version", async () => {
  const w = await world();
  const r = await phxRoute(w.d, "GET", undefined);
  const b = r.body as any;
  assert.equal(b.consentVersion, PHX_CONSENT_VERSION);
  assert.equal(b.tradeFeePct, 0.05);
  assert.equal(b.tradeFeeMaxPct, 0.1);
  assert.equal(b.minDepositUsdc, 20);
  assert.deepEqual(b.minUsedUsdcByLeverage, { 5: 11, 7: 7.86, 10: 5.5 });
  assert.ok(Array.isArray(b.consentPoints) && b.consentPoints.length >= 5);
});


// ---------- fix round 1 ----------

test("phoenix stop: a third key holds the permission -> nothing wiped, a revoke back to the customer's wallet is returned; the customer's wallet -> wiped", async () => {
  const w = await world();
  const out = await activeCustomer(w);
  fakePort(w);
  const third = await generateKeyPairSigner();
  w.st.authority.set(w.customer.address, third.address);                 // an older Mark key, or someone else's
  w.st.order.length = 0;
  const r = await w.call({ op: "stop", auth: await w.sign("stop", T0) });
  assert.equal(r.status, 200);
  const b = r.body as any;
  assert.equal(b.finished, false);
  assert.equal(b.txs.length, 1);
  assert.deepEqual(decodeTx(b.txs[0]).signers, [w.customer.address]);
  assert.deepEqual(w.st.order, [`delegate:${w.customer.address}`]);       // the revoke names the customer's own wallet
  let row = (await w.store.get(w.customer.address))!;
  assert.ok(row.agent_key_enc);
  assert.equal(row.agent_address, out.markKey);
  assert.notDeepEqual((row as any).phx_state, {});
  assert.notEqual(row.status, "revoked");
  w.st.authority.set(w.customer.address, w.customer.address);
  const r2 = await w.call({ op: "stop", auth: await w.sign("stop", T0 + 1) });
  assert.equal((r2.body as any).finished, true);
  row = (await w.store.get(w.customer.address))!;
  assert.equal(row.status, "revoked");
  assert.equal(row.agent_key_enc, "");
  assert.deepEqual((row as any).phx_state, {});
});

test("phoenix start again: within the pending time the same key is kept; once the delegate landed no new delegate is asked for", async () => {
  const w = await world();
  const first = await signedUp(w);
  w.st.now = T0 + 60_000;
  const again = await startAs(w, w.customer, "1.1.1.1", w.st.now);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal((again.body as any).markKey, first.markKey);
  assert.equal((await w.store.get(w.customer.address))!.agent_address, first.markKey);
  w.st.authority.set(w.customer.address, first.markKey);                  // the customer's delegate landed
  w.st.built.length = 0;
  w.st.now = T0 + 120_000;
  const third = await startAs(w, w.customer, "1.1.1.1", w.st.now);
  assert.equal(third.status, 200, JSON.stringify(third.body));
  const b = third.body as any;
  assert.equal(b.markKey, first.markKey);
  assert.equal(b.alreadyApproved, true);
  assert.deepEqual(b.kinds, ["deposit"]);
  assert.ok(!w.st.built.some((x) => x.startsWith("delegate:")));
  const none = await startAs(w, w.customer, "1.1.1.1", w.st.now + 1, "");
  assert.equal(none.status, 200, JSON.stringify(none.body));
  assert.deepEqual((none.body as any).txs, []);
  assert.match((none.body as any).text, /press confirm/i);
  assert.equal((await w.store.get(w.customer.address))!.agent_address, first.markKey);
  assert.equal((await w.call({ op: "confirm", auth: await w.sign("session", w.st.now) })).status, 200);
});

test("phoenix start: two starts at the same moment for one wallet -> one key, one onboarding", async () => {
  const w = await world();
  // both requests read the chain before either one writes anything (a barrier on the first two reads)
  const read = w.d.rpc.positionAuthorityOf;
  let arrived = 0, open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  w.d.rpc.positionAuthorityOf = async (t) => { if (arrived < 2) { if (++arrived === 2) open(); await gate; } return read(t); };
  const [a, b] = await Promise.all([startAs(w, w.customer, "1.1.1.1", T0), startAs(w, w.customer, "1.1.1.1", T0 + 1)]);
  assert.equal(arrived, 2);
  assert.equal(w.st.sent.length, 1, JSON.stringify([a, b]));
  const row = (await w.store.get(w.customer.address))!;
  for (const r of [a, b]) if (r.status === 200) assert.equal((r.body as any).markKey, row.agent_address);
  assert.ok([a, b].some((r) => r.status === 200));
});

test("phoenix start: refused over a stop that kept Mark's key and record; the row keeps both", async () => {
  const w = await world();
  await activeCustomer(w);
  fakePort(w, { net: 1.5, revoked: true });
  w.st.authority.set(w.customer.address, w.customer.address);
  assert.equal(((await w.call({ op: "stop", auth: await w.sign("stop", T0) })).body as any).leftover, true);
  const before = (await w.store.get(w.customer.address))!;
  const r = await startAs(w, w.customer, "1.1.1.1", T0 + 1);
  assert.equal(r.status, 409);
  assert.match((r.body as any).error, /Stop again/);
  const after = (await w.store.get(w.customer.address))!;
  assert.equal(after.agent_key_enc, before.agent_key_enc);
  assert.deepEqual((after as any).phx_state, (before as any).phx_state);
});

test("phoenix onboarding budget: a third new account from one connection on the same day is refused, nothing paid; a new UTC day resets it", async () => {
  const w = await world();
  const ws = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()));
  assert.equal((await startAs(w, ws[0]!, "9.9.9.9")).status, 200);
  assert.equal((await startAs(w, ws[1]!, "9.9.9.9")).status, 200);
  const r = await startAs(w, ws[2]!, "9.9.9.9");
  assert.equal(r.status, 429);
  assert.match((r.body as any).error, /Nothing was paid/);
  assert.equal(w.st.sent.length, 2);                                      // the fee payer did not pay for the third
  assert.equal((await startAs(w, ws[2]!, "8.8.8.8", T0 + 1)).status, 200);  // another connection still may
  const w2 = await world();
  const vs = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()));
  await startAs(w2, vs[0]!, "9.9.9.9"); await startAs(w2, vs[1]!, "9.9.9.9");
  assert.equal((await startAs(w2, vs[2]!, "9.9.9.9")).status, 429);
  w2.st.now = Date.parse("2026-11-29T00:00:05Z");
  assert.equal((await startAs(w2, vs[2]!, "9.9.9.9", w2.st.now)).status, 200);
  assert.equal(w2.st.sent.length, 3);
});

test("phoenix onboarding budget: the global daily limit refuses the same way, and resets the next UTC day", async () => {
  const w = await world({ perDay: 1 });
  const [a, b] = await Promise.all([1, 2].map(() => generateKeyPairSigner()));
  assert.equal((await startAs(w, a!, "1.1.1.1")).status, 200);
  const r = await startAs(w, b!, "2.2.2.2");
  assert.equal(r.status, 429);
  assert.match((r.body as any).error, /Nothing was paid/);
  assert.equal(w.st.sent.length, 1);
  w.st.now = Date.parse("2026-11-29T00:00:05Z");
  assert.equal((await startAs(w, b!, "2.2.2.2", w.st.now)).status, 200);
  assert.equal(w.st.sent.length, 2);
});

test("phoenix onboarding: landed but not visible yet -> says the account was created; the retry reuses the key and does not pay again", async () => {
  const w = await world();
  w.st.sendLands = false;
  const r = await startAs(w, w.customer, "1.1.1.1");
  assert.equal(r.status, 503);
  assert.match((r.body as any).error, /was created/);
  assert.doesNotMatch((r.body as any).error, /Nothing was/i);
  const key = (await w.store.get(w.customer.address))!.agent_address;
  w.st.authority.set(w.customer.address, w.customer.address);             // now visible
  const r2 = await startAs(w, w.customer, "1.1.1.1", T0 + 1);
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal((r2.body as any).markKey, key);
  assert.equal(w.st.sent.length, 1);
});

test("phoenix stop: raw exception text never reaches the customer", async () => {
  const w = await world();
  await activeCustomer(w);
  w.d.withPort = async () => { throw new Error("rpc https://secret-rpc.example/key=abc123 exploded"); };
  const r = await w.call({ op: "stop", auth: await w.sign("stop", T0) });
  const t = JSON.stringify(r.body);
  assert.equal((r.body as any).retry, true);
  assert.doesNotMatch(t, /secret-rpc|abc123|exploded/);
});

// ---------- Task 10 (deferred review items) ----------

test("T10-8: the step back of a failed start is compare-and-set: a row that meanwhile became active (or holds another key) is never wiped", async () => {
  const w = await world();
  w.st.depositSize = 700;                                               // the transactions cannot be built: the start steps back (undo)
  w.st.authority.set(w.customer.address, w.customer.address);
  const bh = w.d.tx.latestBlockhash;
  w.d.tx.latestBlockhash = async () => {                                // ... while a confirm activates the row at the same moment
    const r = w.store.rows.get(w.customer.address)!;
    w.store.rows.set(w.customer.address, { ...r, status: "active" });
    return bh();
  };
  const r = await w.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
  assert.equal(r.status, 500);
  const row = w.store.rows.get(w.customer.address)!;
  assert.equal(row.status, "active", "not stepped back");
  assert.ok(row.agent_key_enc, "the key is kept");
  // the plain case still steps back: pending + this call's key
  const w2 = await world();
  w2.st.depositSize = 700;
  w2.st.authority.set(w2.customer.address, w2.customer.address);
  assert.equal((await w2.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w2.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) })).status, 500);
  noLiveRow(w2);
});

test("T10-9: stop on an already stopped row still reads the chain: a foreign position authority gets the revoke transaction back to the wallet", async () => {
  const w = await world();
  await activeCustomer(w);
  await w.store.update(w.customer.address, { status: "revoked", agent_key_enc: "", phx_state: {} });
  const third = await generateKeyPairSigner();
  w.st.authority.set(w.customer.address, third.address);
  w.st.order.length = 0;
  const r = await w.call({ op: "stop", auth: await w.sign("stop", T0) });
  assert.equal(r.status, 200);
  const b = r.body as any;
  assert.equal(b.finished, false);
  assert.equal(b.txs.length, 1);
  assert.deepEqual(decodeTx(b.txs[0]).signers, [w.customer.address]);
  assert.deepEqual(w.st.order, [`delegate:${w.customer.address}`]);
  for (const pa of [w.customer.address, undefined]) {                  // his own wallet, or no trader account: finished, no transaction
    w.st.authority.set(w.customer.address, pa);
    const r2 = await w.call({ op: "stop", auth: await w.sign("stop", T0 + (pa ? 1 : 2)) });
    assert.equal((r2.body as any).finished, true);
    assert.deepEqual((r2.body as any).txs, []);
  }
});

test("T10-10: a failed opening after the payment says it is not lost (open or refund), and the day's slot stays used", async () => {
  const w = await world();
  w.st.onboardThrows = true;                                            // handed to Phoenix, then failed: may have been sent
  const r = await startAs(w, w.customer, "1.1.1.1");
  assert.equal(r.status, 503);
  assert.match((r.body as any).error, /not lost/);
  assert.match((r.body as any).error, /refund/);
  assert.ok(w.st.notes.some((n) => /erstatten/.test(n)));
  assert.ok(w.store.slots.size > 0, "the wallet's slot of the day stays used");
});

test("W3: status names what Mark can trade with (cross account) and, separately, the USDC in the customer's other Phoenix subaccounts", async () => {
  const w = await world();
  await activeCustomer(w);
  w.d.view = { balanceUsd: async () => 0.05, otherSubaccountsUsd: async () => 782.89, calls: async () => [] };
  const b = (await w.call({ op: "status", auth: await w.sign("session", T0) })).body as any;
  assert.equal(b.accountValueUsd, 0.05);
  assert.equal(b.otherSubaccountsUsd, 782.89);
  w.d.view.otherSubaccountsUsd = async () => { throw new Error("phoenix down"); };
  const b2 = (await w.call({ op: "status", auth: await w.sign("session", T0) })).body as any;
  assert.equal(b2.otherSubaccountsUsd, null, "unreadable = null");
  assert.equal(b2.accountValueUsd, 0.05);
});


test("I9: before an opening the wallet must hold 0.04 SOL (the payment + fees); an existing account needs 0.01; otherwise nothing is saved or asked", async () => {
  for (const sol of [0.03, 0, "throw"] as const) {
    const w = await world();
    w.st.walletSol = sol;
    const r = await w.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
    if (sol === "throw") { assert.equal(r.status, 503); assert.match((r.body as any).error, /nothing was changed/i); }
    else { assert.equal(r.status, 400); assert.match((r.body as any).error, /opening of your Phoenix account/); }
    assert.equal(w.st.sent.length, 0);
    assert.equal(w.store.slots.size, 0, "no opening slot taken");
    assert.equal(w.store.rows.get(w.customer.address), undefined, "no row, no key");
  }
  const w = await world();
  w.st.walletSol = PHX_ONBOARD_CUSTOMER_SOL;
  await signedUp(w);
  assert.equal(w.st.sent.length, 1);
  const w2 = await world();
  w2.st.authority.set(w2.customer.address, w2.customer.address);
  w2.st.walletSol = 0.01;
  const out2 = await signedUp(w2);
  assert.equal(w2.st.sent.length, 0);
  assert.equal((out2 as any).pay, undefined, "an existing account is never paid for again");
});

test("onboarding: the customer's wallet is onboarded through Phoenix's API with Mark's fee payer, the customer never signs it", async () => {
  const w = await world();
  await signedUp(w);
  assert.deepEqual(w.st.sent, [{ owner: w.customer.address, signers: [w.feePayer.address] }]);
});

test("onboarding: an existing Phoenix account WITHOUT DepositCollateral is activated the same way before the deposit; an activated one is not", async () => {
  const w = await world();
  w.st.authority.set(w.customer.address, w.customer.address);
  w.st.notActivated.add(w.customer.address);                          // a plain RegisterTrader account (the proof's first funded run)
  const out = await signedUp(w);
  assert.equal((out as any).onboarded, true);
  assert.deepEqual(w.st.sent, [{ owner: w.customer.address, signers: [w.feePayer.address] }]);
  assert.equal(out.txs.length, 1, "then the customer's deposit + delegate");
  const w2 = await world();
  w2.st.authority.set(w2.customer.address, w2.customer.address);
  const out2 = await signedUp(w2);
  assert.equal((out2 as any).onboarded, false);
  assert.equal(w2.st.sent.length, 0);
});

test("onboarding: sent, but the account is still not activated -> its own message and a note to the owner, the slot stays used, no start-over loop", async () => {
  const w = await world();
  w.st.sendLands = false;
  w.st.authority.set(w.customer.address, w.customer.address);
  w.st.notActivated.add(w.customer.address);
  const r = await startAs(w, w.customer, "1.1.1.1");
  assert.equal(r.status, 503);
  assert.match((r.body as any).error, /not ready for deposits/);
  assert.ok(w.st.notes.some((n) => /weiterhin nicht freigeschaltet/.test(n)));
  assert.ok(w.store.slots.size > 0, "the day's slot stays used");
  const r2 = await startOnly(w, w.customer, "1.1.1.1", T0 + 1);
  assert.equal(r2.status, 200, "the same day: he may try again, but only by paying again");
  assert.ok((r2.body as any).pay, "a new payment is asked for");
  assert.equal(w.st.sent.length, 1, "nothing opened without a new payment");
});

test("onboarding: the activation of an existing account cannot be read -> 503 nothing was changed, nothing sent, no row", async () => {
  const w = await world();
  w.st.authority.set(w.customer.address, w.customer.address);
  w.d.tx.activated = async () => { throw new Error("RPC 503"); };
  const r = await w.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
  assert.equal(r.status, 503);
  assert.match((r.body as any).error, /nothing was changed/i);
  assert.equal(w.st.sent.length, 0);
  noLiveRow(w);
});

test("I3: a stop that ended with something of Mark's left is not a dead end: status says stopping, and Stop finishes it once nothing is left", async () => {
  const w = await world();
  await activeCustomer(w);
  const f = fakePort(w, { net: 1.5, revoked: true });
  w.st.authority.set(w.customer.address, w.customer.address);
  assert.equal(((await w.call({ op: "stop", auth: await w.sign("stop", T0) })).body as any).leftover, true);
  const st = (await w.call({ op: "status", auth: await w.sign("session", T0 + 1) })).body as any;
  assert.equal(st.following, false);
  assert.equal(st.stopping, true);
  // the leftover is gone (closed by hand): Stop again finishes and deletes the key
  f.net = 0; f.revoked = false;
  const r = (await w.call({ op: "stop", auth: await w.sign("stop", T0 + 2) })).body as any;
  assert.equal(r.finished, true);
  assert.ok(!r.leftover);
  const st2 = (await w.call({ op: "status", auth: await w.sign("session", T0 + 3) })).body as any;
  assert.equal(st2.stopping, false);
});


test("I4 (stop): Mark's key is deleted only when a second authority read 2.5 s later still shows the customer's own wallet", async () => {
  const w = await world();
  await activeCustomer(w);
  fakePort(w, { net: 0 });
  w.st.authority.set(w.customer.address, w.customer.address);
  const markKey = (await w.store.get(w.customer.address))!.agent_address;
  w.st.paQueue = [w.customer.address, markKey];                     // a lagging node first, then the truth: Mark still holds it
  const r = (await w.call({ op: "stop", auth: await w.sign("stop", T0) })).body as any;
  assert.equal(r.finished, false);
  assert.ok((await w.store.get(w.customer.address))!.agent_key_enc, "key kept");
  assert.ok(w.st.slept.includes(2500));
  const r2 = (await w.call({ op: "stop", auth: await w.sign("stop", T0 + 1) })).body as any;
  assert.equal(r2.finished, true);
  assert.equal((await w.store.get(w.customer.address))!.agent_key_enc, "");
});

test("phoenix start again the same day after an unpaid start (owner's phone test): the payment is asked for again, no new slots are taken", async () => {
  const w = await world();
  const r1 = await startOnly(w, w.customer, "1.1.1.1");
  assert.ok((r1.body as any).pay);
  const slots = w.store.slots.size;
  const r2 = await startOnly(w, w.customer, "1.1.1.1", T0 + 1);
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.ok((r2.body as any).pay, "asked again");
  assert.equal(w.store.slots.size, slots, "no new connection or global slot");
  const r3 = await payAndOpen(w, w.customer, r2);
  assert.equal(r3.status, 200, JSON.stringify(r3.body));
  assert.equal(w.st.sent.length, 1, "opened once, after the payment");
});

test("owner notes: a Solana wallet's first sign-in is told once, and the paid opening with the fee payer's balance", async () => {
  const w = await world();
  const seen = new Set<string>();
  w.d.noteConnect = async (a) => { if (seen.has(a)) return null; seen.add(a); return seen.size; };
  await w.call({ op: "status", auth: await w.sign("session", T0) });
  await w.call({ op: "status", auth: await w.sign("session", T0) });
  assert.equal(w.st.notes.filter((n) => /hat sich verbunden/.test(n)).length, 1, "once per wallet");
  assert.match(w.st.notes.find((n) => /hat sich verbunden/.test(n))!, /Verbundene Solana-Wallets bisher: 1/);
  await signedUp(w);
  const paid = w.st.notes.find((n) => /für die Kontoeröffnung bezahlt/.test(n));
  assert.ok(paid, "the paid opening is told");
  assert.match(paid!, /Fee Payer jetzt: \d+\.\d{4} SOL/);
});

// ---------- the opening paid by the customer's own wallet (owner 02.12.2026) ----------

/** A Phoenix that opens accounts paid by the customer: records what was built and what was handed over; `changed` = the wallet altered it. */
function customerOpening(w: Awaited<ReturnType<typeof world>>) {
  const log = { built: 0, sent: [] as string[] };
  w.d.tx.customerOnboarding = {
    build: async (owner) => { log.built++; return { tx: `built-for-${owner}`, validUntilBlockHeight: 99n }; },
    send: async (owner, built, signed) => {
      if (signed === "changed") throw new PhxWalletChangedTx("the wallet changed the opening transaction");
      assert.equal(built, `built-for-${owner}`);
      log.sent.push(owner);
      w.st.authority.set(owner, owner); w.st.notActivated.delete(owner);
      return "sigC";
    },
  };
  return log;
}

test("phoenix start, customer-paid: the wallet signs the opening itself, Mark's fee payer pays nothing; the payment stays offered as the fallback", async () => {
  const w = await world();
  const log = customerOpening(w);
  const r = await w.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const b = r.body as any;
  assert.equal(b.opening.tx, `built-for-${w.customer.address}`);
  assert.ok(b.pay, "fallback offered");
  const r2 = await w.call({ op: "openSigned", signed: "signed-by-wallet", amountUsdc: "25", auth: await w.sign("session", T0) });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.deepEqual(log.sent, [w.customer.address]);
  assert.equal(w.st.sent.length, 0, "Mark's fee payer opened nothing");
  assert.equal((r2.body as any).onboarded, true);
  assert.equal((r2.body as any).txs.length, 1, "then his deposit + Mark's permission");
  assert.equal((r2.body as any).markKey, b.markKey);
});

test("phoenix start, customer-paid: a wallet that changed the opening gets 422 (the page uses the payment), nothing opened", async () => {
  const w = await world();
  const log = customerOpening(w);
  await w.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
  const r = await w.call({ op: "openSigned", signed: "changed", amountUsdc: "25", auth: await w.sign("session", T0) });
  assert.equal(r.status, 422, JSON.stringify(r.body));
  assert.deepEqual(log.sent, []);
  assert.equal(w.st.sent.length, 0);
});

test("phoenix start, customer-paid: with Mark's fee payer empty the start still goes through (customer-paid only, no payment offered)", async () => {
  const w = await world();
  customerOpening(w);
  w.st.feeSol = 0;
  const r = await w.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok((r.body as any).opening);
  assert.equal((r.body as any).pay, undefined);
});

test("phoenix start, customer-paid: an opening signed after it expired is refused, nothing opened", async () => {
  const w = await world();
  const log = customerOpening(w);
  await w.call({ op: "start", amountUsdc: "25", consent: CONSENT, auth: await w.sign("start", T0, phxStartValue(25_000_000n, 100, 5, false)) });
  w.st.now = T0 + 4 * 60_000;
  const r = await w.call({ op: "openSigned", signed: "signed-by-wallet", amountUsdc: "25", auth: await w.sign("session", w.st.now) });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.match((r.body as any).error, /expired/);
  assert.deepEqual(log.sent, []);
});
