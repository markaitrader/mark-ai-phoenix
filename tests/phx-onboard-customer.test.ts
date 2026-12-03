// The opening of a Phoenix account paid by the customer's own wallet (lib/phx-tx.ts, owner 02.12.2026): built with his wallet as fee payer,
// signed by his wallet only, checked unchanged, then co-signed and sent by Phoenix. Fakes, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  generateKeyPairSigner, getBase58Decoder, getBase64Decoder, getBase64Encoder, getTransactionDecoder, getTransactionEncoder, signBytes, type KeyPairSigner,
} from "@solana/kit";
import { PhxOnboardRefused, PhxWalletChangedTx, phxCustomerOnboardingTx, phxSendCustomerOnboarding, type PhxOnboardIo } from "../lib/phx-tx.js";

const PHX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const a = async () => (await generateKeyPairSigner()).address as string;

async function setup(o: { payerInAnswer?: string } = {}) {
  const owner = await generateKeyPairSigner();
  const onboarder = await a(), traderPda = await a(), sys = await a();
  const payer = o.payerInAnswer ?? owner.address;
  const resp = {
    instructions: [
      { programId: PHX, keys: [{ pubkey: payer, isSigner: true, isWritable: true }, { pubkey: owner.address as string, isSigner: false, isWritable: false }, { pubkey: traderPda, isSigner: false, isWritable: true }, { pubkey: sys, isSigner: false, isWritable: false }], data: [1, 2, 3] },
      { programId: PHX, keys: [{ pubkey: onboarder, isSigner: true, isWritable: false }, { pubkey: traderPda, isSigner: false, isWritable: true }], data: [4, 5] },
    ],
    traderPda, traderOnboarder: onboarder, txFeePayer: payer, maxPositions: 128, includeRegisterTrader: true,
  };
  const calls = { built: [] as unknown[], sent: [] as { transaction: string; txFeePayer: string }[] };
  const io: PhxOnboardIo = {
    buildRegisterIxs: async (r) => { calls.built.push(r); return resp; },
    sendRegisterIxs: async (r) => {
      calls.sent.push(r);
      const tx = getTransactionDecoder().decode(getBase64Encoder().encode(r.transaction));
      return { signature: getBase58Decoder().decode(tx.signatures[owner.address as never] as Uint8Array) };
    },
    traderPda: async () => traderPda,
    phoenixProgram: () => PHX,
    latestBlockhash: async () => ({ blockhash: await a(), lastValidBlockHeight: 10n }),
    status: async () => ({ confirmationStatus: "confirmed" }) as never,
  };
  return { owner, onboarder, io, calls };
}

/** What a wallet's signTransaction does: puts its signature into its own slot, nothing else. */
async function walletSigns(who: KeyPairSigner, b64: string, change?: (msg: Uint8Array) => void): Promise<string> {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
  const msg = new Uint8Array(tx.messageBytes);
  change?.(msg);
  const sig = await signBytes(who.keyPair.privateKey, msg);
  const out = getTransactionEncoder().encode({ messageBytes: msg as never, signatures: { ...tx.signatures, [who.address]: sig } as never });
  return getBase64Decoder().decode(out);
}

test("customer-paid opening: Phoenix is asked with the customer's wallet as fee payer; only he and Phoenix's onboarder sign, nobody has signed yet", async () => {
  const s = await setup();
  const b = await phxCustomerOnboardingTx(s.io, s.owner.address);
  assert.deepEqual(s.calls.built, [{ traderAuthority: s.owner.address, txFeePayer: s.owner.address, maxPositions: 128 }]);
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b.tx));
  assert.deepEqual(Object.keys(tx.signatures), [s.owner.address, s.onboarder], "the customer is the fee payer (first)");
  assert.ok(Object.values(tx.signatures).every((v) => v === null), "unsigned");
});

test("customer-paid opening: an answer with another fee payer is refused (Mark's fee payer never pays here)", async () => {
  const s = await setup({ payerInAnswer: await a() });
  await assert.rejects(phxCustomerOnboardingTx(s.io, s.owner.address), (e: unknown) => e instanceof PhxOnboardRefused && /fee payer/.test((e as Error).message));
});

test("customer-paid opening: the signed copy is handed to Phoenix and confirmed", async () => {
  const s = await setup();
  const b = await phxCustomerOnboardingTx(s.io, s.owner.address);
  const signed = await walletSigns(s.owner, b.tx);
  const sig = await phxSendCustomerOnboarding(s.io, s.owner.address, b.tx, signed, { sleep: async () => undefined });
  assert.equal(s.calls.sent.length, 1);
  assert.equal(s.calls.sent[0]!.txFeePayer, s.owner.address);
  assert.equal(s.calls.sent[0]!.transaction, signed);
  assert.ok(sig.length > 40);
});

test("customer-paid opening: a wallet that changed the message is refused before Phoenix sees it (the page then uses the payment)", async () => {
  const s = await setup();
  const b = await phxCustomerOnboardingTx(s.io, s.owner.address);
  const changed = await walletSigns(s.owner, b.tx, (m) => { m[m.length - 1] ^= 1; });
  await assert.rejects(phxSendCustomerOnboarding(s.io, s.owner.address, b.tx, changed), (e: unknown) => e instanceof PhxWalletChangedTx);
  assert.equal(s.calls.sent.length, 0);
});

test("customer-paid opening: no or a wrong signature of the wallet, or a filled onboarder slot, is refused and nothing is sent", async () => {
  const s = await setup();
  const b = await phxCustomerOnboardingTx(s.io, s.owner.address);
  await assert.rejects(phxSendCustomerOnboarding(s.io, s.owner.address, b.tx, b.tx), PhxOnboardRefused);              // unsigned
  const stranger = await generateKeyPairSigner();
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b.tx));
  const bad = getBase64Decoder().decode(getTransactionEncoder().encode({ ...tx, signatures: { ...tx.signatures, [s.owner.address]: await signBytes(stranger.keyPair.privateKey, new Uint8Array(tx.messageBytes)) } as never }));
  await assert.rejects(phxSendCustomerOnboarding(s.io, s.owner.address, b.tx, bad), /no valid signature/);
  const signed = getTransactionDecoder().decode(getBase64Encoder().encode(await walletSigns(s.owner, b.tx)));
  const both = getBase64Decoder().decode(getTransactionEncoder().encode({ ...signed, signatures: { ...signed.signatures, [s.onboarder]: new Uint8Array(64).fill(7) } as never }));
  await assert.rejects(phxSendCustomerOnboarding(s.io, s.owner.address, b.tx, both), /onboarder's signature slot/);
  assert.equal(s.calls.sent.length, 0);
});
