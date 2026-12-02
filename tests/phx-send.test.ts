import { test } from "node:test";
import assert from "node:assert/strict";
import { COMPUTE_BUDGET_PROGRAM, PHX_CONFIRM_WAIT_MS, PHX_CU_LIMIT, PHX_CU_PRICE_MICROLAMPORTS, PHX_RPC_MISSING, computeBudgetIxs, phxComputeBudget, phxRpcUrl, requirePhxRpcUrl, sameIx, waitConfirmed } from "../lib/phx-send.js";

test("I6: compute budget: SetComputeUnitLimit (2 + u32 LE) and SetComputeUnitPrice (3 + u64 LE), no accounts; env override, bad values throw", () => {
  const cb = phxComputeBudget({});
  assert.deepEqual(cb, { unitLimit: PHX_CU_LIMIT, microLamports: PHX_CU_PRICE_MICROLAMPORTS });
  const [l, p] = computeBudgetIxs({ unitLimit: 400_000, microLamports: 20_000 });
  assert.equal(String(l!.programAddress), COMPUTE_BUDGET_PROGRAM);
  assert.deepEqual([...l!.data!], [2, 0x80, 0x1a, 0x06, 0x00]);
  assert.deepEqual([...p!.data!], [3, 0x20, 0x4e, 0, 0, 0, 0, 0, 0]);
  assert.equal(l!.accounts!.length + p!.accounts!.length, 0);
  assert.deepEqual(phxComputeBudget({ PHX_CU_LIMIT: "600000", PHX_CU_PRICE_MICROLAMPORTS: "0" }), { unitLimit: 600_000, microLamports: 0 });
  for (const bad of [{ PHX_CU_LIMIT: "2000000" }, { PHX_CU_LIMIT: "abc" }, { PHX_CU_PRICE_MICROLAMPORTS: "-1" }, { PHX_CU_PRICE_MICROLAMPORTS: "99999999" }]) assert.throws(() => phxComputeBudget(bad), /compute budget/);
  assert.ok(sameIx(l!, computeBudgetIxs(cb)[0]!));
  assert.ok(!sameIx(p!, computeBudgetIxs({ ...cb, microLamports: 1 })[1]!));
});

test("I8: SOLANA_RPC_URL is required, no public fallback", () => {
  assert.equal(phxRpcUrl({}), undefined);
  assert.equal(phxRpcUrl({ SOLANA_RPC_URL: "  " }), undefined);
  assert.equal(phxRpcUrl({ SOLANA_RPC_URL: "https://rpc.example.com/key" }), "https://rpc.example.com/key");
  assert.throws(() => requirePhxRpcUrl({}), new RegExp(PHX_RPC_MISSING.slice(0, 20)));
});

test("I1: the confirmation wait is capped at about 20 s; an on-chain error throws at once", async () => {
  let waited = 0, reads = 0;
  const sleep = async (ms: number) => { waited += ms; };
  await assert.rejects(waitConfirmed(async () => { reads++; return null; }, "sig1", { sleep }), /not confirmed within 20 s/);
  assert.ok(waited <= PHX_CONFIRM_WAIT_MS + 1500 && waited >= PHX_CONFIRM_WAIT_MS - 1500, `waited ${waited}`);
  assert.ok(reads <= 14);
  assert.equal(await waitConfirmed(async () => ({ confirmationStatus: "confirmed" }), "s", { sleep }), "s");
  await assert.rejects(waitConfirmed(async () => ({ err: { InstructionError: [0, "x"] } }), "s", { sleep }), /failed on chain/);
});
