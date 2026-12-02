// Onboarding of a customer's Phoenix trader account through Phoenix's public API (lib/phx-tx.ts): the pure answer check and the flow
// (build -> check -> compile -> Mark's fee payer signs partially -> Phoenix co-signs and sends) with fakes, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSigner, getBase64Encoder, getTransactionDecoder, type KeyPairSigner } from "@solana/kit";
import { PhxOnboardRefused, phxOnboard, phxOnboardingFrom, type PhxOnboardIo } from "../lib/phx-tx.js";

const PHX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const a = async () => (await generateKeyPairSigner()).address as string;

async function setup() {
  const owner = await a(), onboarder = await a(), traderPda = await a(), sys = await a();
  const payer = await generateKeyPairSigner();
  // the shape Phoenix answered on 29.11.2026 for a fresh wallet with another fee payer: two Phoenix instructions, signers = fee payer, onboarder
  const resp = () => ({
    instructions: [
      { programId: PHX, keys: [{ pubkey: payer.address as string, isSigner: true, isWritable: true }, { pubkey: owner, isSigner: false, isWritable: false }, { pubkey: traderPda, isSigner: false, isWritable: true }, { pubkey: sys, isSigner: false, isWritable: false }], data: [1, 2, 3] },
      { programId: PHX, keys: [{ pubkey: onboarder, isSigner: true, isWritable: false }, { pubkey: traderPda, isSigner: false, isWritable: true }], data: [4, 5] },
    ],
    traderPda, traderOnboarder: onboarder, txFeePayer: payer.address as string, maxPositions: 128, includeRegisterTrader: true,
  });
  return { owner, onboarder, traderPda, payer, resp, want: { owner, payer: payer.address as string, traderPda, phoenixProgram: PHX } };
}

test("onboarding answer: the shape Phoenix sends is accepted (fee payer + Phoenix's onboarder sign, the customer never)", async () => {
  const s = await setup();
  const ob = phxOnboardingFrom(s.resp(), s.want);
  assert.equal(ob.onboarder, s.onboarder);
  assert.equal(ob.ixs.length, 2);
  assert.equal(ob.includeRegisterTrader, true);
});

test("onboarding answer: every deviation is refused (PhxOnboardRefused, nothing sent)", async () => {
  const s = await setup();
  const bad: [string, (r: any) => void, RegExp][] = [
    ["other fee payer", (r) => { r.txFeePayer = s.owner; }, /fee payer/],
    ["other trader account", (r) => { r.traderPda = s.onboarder; }, /trader account/],
    ["onboarder = fee payer", (r) => { r.traderOnboarder = s.payer.address; }, /onboarder/],
    ["onboarder = customer", (r) => { r.traderOnboarder = s.owner; }, /onboarder/],
    ["onboarder unreadable", (r) => { r.traderOnboarder = "nope"; }, /onboarder/],
    ["no instructions", (r) => { r.instructions = []; }, /no instructions/],
    ["foreign program", (r) => { r.instructions[0].programId = s.traderPda; }, /program/],
    ["the customer signs", (r) => { r.instructions[0].keys[1].isSigner = true; }, /signer/],
    ["a foreign signer", (r) => { r.instructions[0].keys[3].isSigner = true; }, /signer/],
    ["onboarder signs nothing", (r) => { r.instructions[1].keys[0].isSigner = false; }, /signs no instruction/],
    ["data not bytes", (r) => { r.instructions[1].data = [1, 300]; }, /bytes/],
    ["unreadable account", (r) => { r.instructions[1].keys[1].pubkey = "x"; }, /unreadable/],
    ["bigger account (more rent)", (r) => { r.maxPositions = 4096; }, /maxPositions/],
    ["too many instructions", (r) => { r.instructions.push(r.instructions[1], r.instructions[1]); }, /at most/],
    ["another wallet's account", (r) => { r.instructions[0].keys[1].pubkey = r.instructions[0].keys[3].pubkey; }, /name the customer/],
    ["trader account not named", (r) => { r.instructions[0].keys[2].pubkey = r.instructions[0].keys[3].pubkey; r.instructions[1].keys[1].pubkey = r.instructions[0].keys[3].pubkey; }, /name the customer/],
  ];
  for (const [what, mutate, re] of bad) {
    const r = s.resp(); mutate(r);
    assert.throws(() => phxOnboardingFrom(r, s.want), (e: unknown) => e instanceof PhxOnboardRefused && re.test((e as Error).message), what);
  }
});

function io(s: Awaited<ReturnType<typeof setup>>, o: { resp?: any; answerSig?: (own: string) => string; buildThrows?: boolean; sendThrows?: boolean; chainErr?: boolean } = {}) {
  const calls = { built: [] as unknown[], sent: [] as { transaction: string; traderAuthority: string; txFeePayer: string }[], statuses: 0 };
  const x: PhxOnboardIo = {
    buildRegisterIxs: async (r) => { calls.built.push(r); if (o.buildThrows) throw new Error("HTTP 500"); return o.resp ?? s.resp(); },
    sendRegisterIxs: async (r) => {
      calls.sent.push(r);
      if (o.sendThrows) throw new Error("HTTP 502");
      const tx = getTransactionDecoder().decode(getBase64Encoder().encode(r.transaction));
      const own = Object.values(tx.signatures).find((v) => v !== null)!;
      const { getBase58Decoder } = await import("@solana/kit");
      const sig = getBase58Decoder().decode(own as Uint8Array);
      return { signature: o.answerSig ? o.answerSig(sig) : sig } as never;
    },
    traderPda: async () => s.traderPda,
    phoenixProgram: () => PHX,
    latestBlockhash: async () => ({ blockhash: await a(), lastValidBlockHeight: 10n }),
    status: async () => { calls.statuses++; return (o.chainErr ? { err: { InstructionError: [0, "Custom"] }, confirmationStatus: "confirmed" } : { confirmationStatus: "confirmed" }) as never; },
  };
  return { x, calls };
}

test("onboard: asks Phoenix with the customer as authority and Mark's fee payer as payer; only the fee payer signs here, the onboarder slot stays for Phoenix", async () => {
  const s = await setup();
  const { x, calls } = io(s);
  const sig = await phxOnboard(x, { owner: s.owner, payer: s.payer }, { sleep: async () => undefined });
  assert.deepEqual(calls.built, [{ traderAuthority: s.owner, txFeePayer: s.payer.address, maxPositions: 128 }]);
  assert.equal(calls.sent.length, 1);
  assert.equal(calls.sent[0]!.traderAuthority, s.owner);
  assert.equal(calls.sent[0]!.txFeePayer, s.payer.address);
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(calls.sent[0]!.transaction));
  assert.deepEqual(Object.keys(tx.signatures).sort(), [s.payer.address, s.onboarder].sort());
  assert.notEqual(tx.signatures[s.payer.address as never], null, "Mark's fee payer signed");
  assert.equal(tx.signatures[s.onboarder as never], null, "the onboarder slot is Phoenix's");
  assert.equal(Object.keys(tx.signatures).includes(s.owner), false, "the customer does not sign");
  assert.ok(sig.length > 40);
  assert.ok(calls.statuses >= 1, "waited for confirmed");
});

test("onboard: no compute budget instructions (Phoenix validates the transaction it co-signs, as in the proof run)", async () => {
  const s = await setup();
  const { x, calls } = io(s);
  await phxOnboard(x, { owner: s.owner, payer: s.payer as KeyPairSigner }, { sleep: async () => undefined });
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(calls.sent[0]!.transaction));
  const { getCompiledTransactionMessageDecoder } = await import("@solana/kit");
  const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as any;
  assert.equal(msg.instructions.length, 2);
  const programs = msg.instructions.map((i: any) => String(msg.staticAccounts[i.programAddressIndex]));
  assert.deepEqual(programs, [PHX, PHX]);
});

test("onboard: a refused answer or a failed build sends nothing and is a PhxOnboardRefused; a failed send or a foreign signature is not", async () => {
  const s = await setup();
  const r = s.resp(); r.instructions[0]!.keys[1]!.isSigner = true;                // the customer would have to sign
  const bad = io(s, { resp: r });
  await assert.rejects(phxOnboard(bad.x, { owner: s.owner, payer: s.payer }), PhxOnboardRefused);
  assert.equal(bad.calls.sent.length, 0);
  const down = io(s, { buildThrows: true });
  await assert.rejects(phxOnboard(down.x, { owner: s.owner, payer: s.payer }), PhxOnboardRefused);
  assert.equal(down.calls.sent.length, 0);
  const sendFail = io(s, { sendThrows: true });
  await assert.rejects(phxOnboard(sendFail.x, { owner: s.owner, payer: s.payer }), (e: unknown) => !(e instanceof PhxOnboardRefused));
  const other = io(s, { answerSig: () => "5".repeat(88) });
  await assert.rejects(phxOnboard(other.x, { owner: s.owner, payer: s.payer }, { sleep: async () => undefined }), (e: unknown) => !(e instanceof PhxOnboardRefused) && /signature/.test((e as Error).message));
  assert.equal(other.calls.statuses, 0, "a foreign signature is not waited for as ours");
  const onChain = io(s, { chainErr: true });                                       // sent, failed on chain: not a refusal (the day's slot stays used)
  await assert.rejects(phxOnboard(onChain.x, { owner: s.owner, payer: s.payer }, { sleep: async () => undefined }), (e: unknown) => !(e instanceof PhxOnboardRefused) && /on chain/.test((e as Error).message));
});

