import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fromTicks, parseMarkets, szDecimalsOf, toBaseLots, toTicks } from "../lib/phx-markets.js";

const MARK14 = ["BTC", "SUI", "NEAR", "ZEC", "UNI", "ADA", "SOL", "ETH", "XRP", "BNB", "DOGE", "AVAX", "LINK", "AAVE"];
const json = JSON.parse(readFileSync(new URL("./fixtures/phx-markets.json", import.meta.url), "utf8"));
const mk = parseMarkets(json);

test("all 14 Mark symbols present", () => {
  for (const s of MARK14) assert.ok(mk.get(s), s);
});

test("live sample values SOL/ETH/BTC", () => {
  assert.deepEqual(mk.get("SOL"), { symbol: "SOL", tickSize: 100, baseLotsDecimals: 2, maxLeverage: 25, assetId: 0 });
  assert.deepEqual(mk.get("ETH"), { symbol: "ETH", tickSize: 100, baseLotsDecimals: 3, maxLeverage: 25, assetId: 2 });
  assert.deepEqual(mk.get("BTC"), { symbol: "BTC", tickSize: 100, baseLotsDecimals: 4, maxLeverage: 40, assetId: 1 });
});

test("szDecimalsOf = baseLotsDecimals", () => {
  assert.equal(szDecimalsOf(mk.get("BTC")!), 4);
});

test("toBaseLots floors", () => {
  const sol = mk.get("SOL")!;
  assert.equal(toBaseLots(0.019, sol), 1n);
  assert.equal(toBaseLots(0.009, sol), 0n);
  assert.equal(toBaseLots(1.5, sol), 150n);
  assert.equal(toBaseLots(0.29, sol), 29n);
  assert.equal(toBaseLots(0.0199999999, sol), 1n);
  assert.equal(toBaseLots(0.02, sol), 2n);
});

test("toTicks rounds to tick, fromTicks inverts", () => {
  const sol = mk.get("SOL")!;
  assert.equal(toTicks(150, sol), 15000n);
  assert.equal(toTicks(150.1234, sol), 15012n);
  assert.equal(fromTicks(15012n, sol), 150.12);
});

test("garbage input: no throw, unknown symbol undefined", () => {
  assert.equal(mk.get("NOPE"), undefined);
  assert.equal(parseMarkets(null).size, 0);
  assert.equal(parseMarkets([{ symbol: "X" }, null, 5]).size, 0);
});

test("toTicks guards bad price", () => {
  const sol = mk.get("SOL")!;
  for (const px of [NaN, Infinity, 0, -5]) assert.equal(toTicks(px, sol), undefined);
});

test("toTicksDir: up = ceil, down = floor, on-tick and float noise stay put, bad price undefined", async () => {
  const { toTicksDir } = await import("../lib/phx-markets.js");
  const sol = mk.get("SOL")!;
  assert.equal(toTicksDir(97.123, sol, "up"), 9713n);
  assert.equal(toTicksDir(97.127, sol, "down"), 9712n);
  assert.equal(toTicksDir(97.12, sol, "up"), 9712n);
  assert.equal(toTicksDir(97.12, sol, "down"), 9712n);
  assert.equal(toTicksDir(97.12000000000001, sol, "up"), 9712n);   // float noise is not a reason for a tick more
  assert.equal(toTicksDir(97.11999999999999, sol, "down"), 9712n);
  for (const px of [NaN, Infinity, 0, -1]) assert.equal(toTicksDir(px, sol, "up"), undefined);
  assert.equal(toTicksDir(0.001, sol, "down"), undefined);          // below one tick: never a zero price
});

test("protectiveTicks: the safe direction (stop toward the entry, take profit short of the target)", async () => {
  const { protectiveTicks } = await import("../lib/phx-markets.js");
  const sol = mk.get("SOL")!;
  assert.equal(protectiveTicks("stop", true, 97.123, sol), 9713n);    // long stop rounds UP
  assert.equal(protectiveTicks("stop", false, 103.127, sol), 10312n); // short stop rounds DOWN
  assert.equal(protectiveTicks("tp", true, 105.129, sol), 10512n);    // long TP rounds DOWN
  assert.equal(protectiveTicks("tp", false, 94.121, sol), 9413n);     // short TP rounds UP
  assert.equal(protectiveTicks("stop", true, NaN, sol), undefined);
});

test("toTicks: a positive price below half a tick is undefined, never 0", () => {
  const sol = mk.get("SOL")!;
  assert.equal(toTicks(0.004, sol), undefined);
  assert.equal(toTicks(0.006, sol), 1n);
});
