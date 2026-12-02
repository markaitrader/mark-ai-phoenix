import { test } from "node:test";
import assert from "node:assert/strict";
import { PHX_FEE_BPS, PHX_MAX_FEE_BPS, assertFeeOk, phxBuilderAuthority, phxFeeBps } from "../lib/phx-fee.js";

test("constants", () => {
  assert.equal(PHX_FEE_BPS, 5);
  assert.equal(PHX_MAX_FEE_BPS, 10);
});
test("default 5", () => assert.equal(phxFeeBps({}), 5));
test("env 10 ok, 0 ok", () => {
  assert.equal(phxFeeBps({ PHX_FEE_BPS: "10" }), 10);
  assert.equal(phxFeeBps({ PHX_FEE_BPS: "0" }), 0);
});
test("env 11 throws", () => assert.throws(() => phxFeeBps({ PHX_FEE_BPS: "11" }), /fee above ceiling/));
test("env -1 throws", () => assert.throws(() => phxFeeBps({ PHX_FEE_BPS: "-1" })));
test("env garbage throws", () => assert.throws(() => phxFeeBps({ PHX_FEE_BPS: "abc" })));
test("assertFeeOk", () => {
  assertFeeOk(10);
  assert.throws(() => assertFeeOk(10.5), /fee above ceiling/);
  assert.throws(() => assertFeeOk(-0.1));
});
test("builder authority", () => {
  const ok = "11111111111111111111111111111111";
  assert.equal(phxBuilderAuthority({ PHX_BUILDER_AUTHORITY: ok }), ok);
  assert.equal(phxBuilderAuthority({ PHX_BUILDER_AUTHORITY: "not-base58-0OIl" }), undefined);
  assert.equal(phxBuilderAuthority({ PHX_BUILDER_AUTHORITY: "abc" }), undefined);
  assert.equal(phxBuilderAuthority({}), undefined);
});
