import { describe, expect, test } from "bun:test";
import { num, normSymbol, parseCall } from "../../server/telegram/parse";

describe("num", () => {
  test("thousands and decimals", () => {
    expect(num("97,500")).toBe(97500);
    expect(num("97,500.5")).toBe(97500.5);
    expect(num("1.234,5")).toBe(1234.5);
    expect(num("0,52")).toBe(0.52);
    expect(num("$182.5")).toBe(182.5);
    expect(num("abc")).toBeUndefined();
  });
});

describe("normSymbol", () => {
  test("pairs and tags", () => {
    expect(normSymbol("#BTC")).toBe("BTC");
    expect(normSymbol("BTC/USDT")).toBe("BTC");
    expect(normSymbol("eth-perp")).toBe("ETH");
    expect(normSymbol("SOLUSDT")).toBe("SOL");
  });
});

describe("parseCall", () => {
  test("multi-line long with three targets", () => {
    expect(parseCall("🟢 LONG #BTC\nEntry: 97,500\nSL: 94,500\nTP1: 99,000\nTP2: 100,500\nTP3: 102,000")).toEqual({
      kind: "open", symbol: "BTC", side: "LONG", entry: 97500, stop: 94500, tps: [99000, 100500, 102000],
    });
  });
  test("one-line short on a pair", () => {
    expect(parseCall("BTC/USDT SHORT entry 97500 stop 99000 tp 95000")).toEqual({ kind: "open", symbol: "BTC", side: "SHORT", entry: 97500, stop: 99000, tps: [95000] });
  });
  test("@ entry and a slash list of targets", () => {
    expect(parseCall("Long SOL @ 182.5, SL 176, TP 190 / 195 / 200")).toEqual({ kind: "open", symbol: "SOL", side: "LONG", entry: 182.5, stop: 176, tps: [190, 195, 200] });
  });
  test("a side without any level is no call", () => {
    expect(parseCall("Short $ETH now")).toBeNull();
  });
  test("a stop on the wrong side is dropped", () => {
    const c = parseCall("LONG #BTC entry 100 SL 120 TP 130");
    expect(c).toEqual({ kind: "open", symbol: "BTC", side: "LONG", entry: 100, tps: [130] });
  });
  test("results", () => {
    expect(parseCall("✅ TP1 hit #BTC")).toEqual({ kind: "tp", symbol: "BTC", idx: 1 });
    expect(parseCall("TP3 hit SOL at 200")).toEqual({ kind: "close", symbol: "SOL", why: "target", price: 200 });
    expect(parseCall("❌ SL hit ETH")).toEqual({ kind: "close", symbol: "ETH", why: "stop" });
    expect(parseCall("BTC closed at 98,000")).toEqual({ kind: "close", symbol: "BTC", why: "close", price: 98000 });
    expect(parseCall("Close #ZEC")).toEqual({ kind: "close", symbol: "ZEC", why: "close" });
  });
  test("chat is not a call", () => {
    expect(parseCall("gm everyone")).toBeNull();
    expect(parseCall("the market looks long term bullish")).toBeNull();
    expect(parseCall("")).toBeNull();
  });
});

// Mark's own messages (@AskMarkAI_bot), as they come in the group
describe("Mark's format", () => {
  test("new call", () => {
    expect(parseCall("short $ADA from 0.1453\nstop 0.1497 · targets 0.1431 / 0.1409 / 0.1380\n5x, 20% of the account\nafter tp1 the stop moves to just behind entry (0.5%)\naccount 17,681 · goal 110,000\ntracked to the end, win or loss"))
      .toEqual({ kind: "open", symbol: "ADA", side: "SHORT", entry: 0.1453, stop: 0.1497, tps: [0.1431, 0.1409, 0.138] });
    expect(parseCall("second go at $SUI short, from 0.6586\nstop 0.6783 · targets 0.6487 / 0.6388 / 0.6257\n5x, 20% of the account. after tp1 the stop moves to just behind entry\naccount 18,180 · goal 110,000"))
      .toEqual({ kind: "open", symbol: "SUI", side: "SHORT", entry: 0.6586, stop: 0.6783, tps: [0.6487, 0.6388, 0.6257] });
  });
  test("results", () => {
    expect(parseCall("tp1 hit on $BNB short at 543.208\nopen profit at this level: +240 usd (+7.05% on margin)\nstill open, stop now at 554.237 (just behind the entry 551.480)"))
      .toEqual({ kind: "tp", symbol: "BNB", idx: 1 });
    expect(parseCall("stopped on $UNI short. part of the game.\n4.6151 to 4.7536\n-565 usd (-15.45% on margin)\naccount 17,116 · goal 110,000"))
      .toEqual({ kind: "close", symbol: "UNI", why: "stop", price: 4.7536 });
    expect(parseCall("stopped just behind entry on $BNB short. the stop sat 0.5% behind entry after tp1\n551.480 to 554.237\n-100 usd (-2.95% on margin)"))
      .toEqual({ kind: "close", symbol: "BNB", why: "stop", price: 554.237 });
    expect(parseCall("closed in profit: tp3 done on $ADA short\n0.1487 to 0.1413\n+811 usd (+24.53% on margin)"))
      .toEqual({ kind: "close", symbol: "ADA", why: "target", price: 0.1413 });
    expect(parseCall("$ADA short closed by hand at market\n0.1417 to 0.1455\n-499 usd (-13.64% on margin)\ncut it before the stop. part of the game."))
      .toEqual({ kind: "close", symbol: "ADA", why: "close", price: 0.1455 });
  });
  test("whales, recaps and chart notes are never calls", () => {
    expect(parseCall("A +244% whale just added to their $BTC short: $10.7M → $12.2M 🐋\n3 of 3 top whales short BTC, 0 long · nfa")).toBeNull();
    expect(parseCall("A +1895% whale just closed a $3.4M $BTC short (entry 59,540) 🐋\ntop whales on BTC: 1 long vs 6 short · nfa")).toBeNull();
    expect(parseCall("daily recap · 5 closed (3W/1L/1 flat) · day +$1,238\nopen: $UNI short, $SUI short, $LINK short, $ADA short\naccount $17,681 · goal $110,000")).toBeNull();
    expect(parseCall("$UNI is sitting at 4.7114, trend still leaning down\n\nbull case: reclaim 4.7294, then 4.7668\nbear case: lose 4.6864, then 4.6670")).toBeNull();
    expect(parseCall("watching $NEAR at 2.9325\n\nbull case: reclaim 2.9717, then 3.0658")).toBeNull();
  });
});

import { sameCall, siteCalls } from "../../server/history/site";
describe("site import", () => {
  test("the group's rounded entry is the same call", () => {
    const tg = { symbol: "SUI", side: "SHORT", entry: 0.6586, openedAt: new Date("2026-11-29T14:00:17Z") };
    expect(sameCall(tg, { symbol: "SUI", side: "SHORT", entry: 0.65859, opened: "2026-11-29T14:00:09Z" })).toBe(true);
    expect(sameCall(tg, { symbol: "SUI", side: "SHORT", entry: 0.6665, opened: "2026-11-26T23:00:09Z" })).toBe(false);
  });
  test("unreadable calls are dropped", () => {
    expect(siteCalls({ calls: [{ id: 1, symbol: "BTC", side: "LONG", entry: 1, stop: 0.9, opened: "2026-10-06T14:10:00Z" }, { id: 2, symbol: "X", side: "UP", entry: 1, stop: 1, opened: "x" }] })).toHaveLength(1);
  });
});
