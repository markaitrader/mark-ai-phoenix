/**
 * Reads Mark's calls from a Telegram message. PURE. Tolerant of the usual call formats:
 *
 *   🟢 LONG #BTC            BTC/USDT SHORT            Long SOL @ 182.5, SL 176, TP 190 / 195 / 200
 *   Entry: 97,500           entry 97500 stop 99000    Short ETH-PERP entry 3,410 sl 3,520 tp1 3,300 tp2 3,200
 *   SL: 94,500 / TP1: 99,000 / TP2 … / TP3 …
 *
 *   Close BTC · BTC closed at 98,000 · ❌ SL hit ETH · ✅ TP3 hit SOL · TP1 hit BTC (moves the stop to entry)
 *
 * and Mark's own form (@AskMarkAI_bot):
 *   short $ADA from 0.1453 / stop 0.1497 · targets 0.1431 / 0.1409 / 0.1380
 *   tp1 hit on $BNB short at 543.208 · stopped on $UNI short. 4.6151 to 4.7536 · closed in profit: tp3 done on $ADA short
 *   $ADA short closed by hand at market 0.1417 to 0.1455
 *
 * Anything that is not clearly a call is null: a chat message never opens a trade by accident.
 */
export type Side = "LONG" | "SHORT";
export type ParsedCall =
  | { kind: "open"; symbol: string; side: Side; entry?: number; stop?: number; tps: number[] }
  | { kind: "tp"; symbol: string; idx: number }
  | { kind: "close"; symbol: string; price?: number; why: "close" | "stop" | "target" };

const QUOTES = /(?:[\/\-_ ]?(?:USDT|USDC|USD|PERP|PERPS))+$/;
/** "$btc", "#BTC", "BTC/USDT", "eth-perp", "SOLUSDT" -> "BTC", "ETH", "SOL". */
export function normSymbol(s: string): string | undefined {
  const t = s.replace(/^[#$]/, "").toUpperCase().replace(QUOTES, "").replace(/[^A-Z0-9]/g, "");
  return /^[A-Z][A-Z0-9]{1,9}$/.test(t) ? t : undefined;
}

/** "97,500" -> 97500, "0,52" -> 0.52, "1.234,5" -> 1234.5, "97 500" is two numbers. */
export function num(s: string): number | undefined {
  let t = s.trim().replace(/[$€\s]/g, "");
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) t = t.replace(/,/g, "");            // 97,500.5
  // dots as thousands only when that is certain (1.234,5 or 1.234.567): "554.237" is a price with decimals
  else if (/^\d{1,3}(\.\d{3})+,\d+$|^\d{1,3}(\.\d{3}){2,}$/.test(t)) t = t.replace(/\./g, "").replace(",", ".");
  else t = t.replace(",", ".");
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

const NUM = String.raw`\$?\d+(?:[.,]\d+)*`;
const WORDS_NOT_SYMBOLS = new Set(["LONG", "SHORT", "BUY", "SELL", "ENTRY", "SL", "TP", "TP1", "TP2", "TP3", "STOP", "LOSS", "TAKE", "PROFIT", "CLOSE", "CLOSED", "HIT", "AT", "TARGET", "TARGETS", "LEVERAGE", "CROSS", "ISOLATED", "MARKET", "LIMIT", "NOW", "NEW", "CALL", "SIGNAL", "PRICE", "ZONE", "AND", "THE", "FOR", "OPEN", "OPENED"]);

/** The first word in the text that reads as a coin: a #/$ tag first, then PAIR forms, then a bare upper-case word next to the side. */
function symbolIn(text: string): string | undefined {
  const tag = /[#$]([A-Za-z][A-Za-z0-9]{1,9})/.exec(text);
  if (tag) { const s = normSymbol(tag[1]!); if (s) return s; }
  const pair = /\b([A-Za-z][A-Za-z0-9]{1,9})(?:[\/\-_]?)(?:USDT|USDC|USD|PERP)\b/i.exec(text);
  if (pair) { const s = normSymbol(pair[1]!); if (s && !WORDS_NOT_SYMBOLS.has(s)) return s; }
  for (const m of text.matchAll(/\b([A-Za-z][A-Za-z0-9]{1,9})\b/g)) {
    const w = m[1]!;
    if (w !== w.toUpperCase()) continue;                                       // a bare coin is written in capitals ("Long SOL"), never "long term"
    const s = normSymbol(w);
    if (s && !WORDS_NOT_SYMBOLS.has(s) && !/^\d/.test(s)) return s;
  }
  return undefined;
}

function after(text: string, label: RegExp): number | undefined {
  const m = new RegExp(String.raw`(?:${label.source})\s*(?:price)?\s*[:=@\-–]?\s*(${NUM})`, "i").exec(text);
  return m ? num(m[1]!) : undefined;
}

function targets(text: string): number[] {
  const out: number[] = [];
  // TP1: x, TP2: y, TP3: z (each on its own)
  const numbered = [...text.matchAll(new RegExp(String.raw`\b(?:tp|target)\s?([1-9])(?!\d)\s*[:=@\-–]?\s*(${NUM})`, "gi"))];
  if (numbered.length) {
    for (const m of numbered.sort((a, b) => Number(a[1]) - Number(b[1]))) { const v = num(m[2]!); if (v) out.push(v); }
    return out;
  }
  // TP 190 / 195 / 200  or  Targets: 190, 195, 200
  const list = new RegExp(String.raw`\b(?:tps?|targets?|take\s*profits?)\s*[:=@\-–]?\s*((?:${NUM}\s*(?:[\/|,;]|and|\s)\s*)*${NUM})`, "i").exec(text);
  if (list) for (const p of list[1]!.split(/\s*(?:[\/|;]|,\s|\sand\s|\s)\s*/)) { const v = num(p); if (v) out.push(v); }
  return out;
}

/** The exit price of a result message: "0.1487 to 0.1413" (Mark's form) or "at 98,000". */
function exitPrice(text: string): number | undefined {
  const m = new RegExp(String.raw`(${NUM})\s*(?:to|→|->)\s*(${NUM})`, "i").exec(text);
  return m ? num(m[2]!) : after(text, /\bat|@|bei/);
}

/** Messages that mention a coin and a side but are no call of Mark's: whale alerts, recaps, chart notes. */
const NOT_A_CALL = /whale|🐋|\brecap\b|daily|weekly|bull case|bear case|watching\s+\$/i;

export function parseCall(raw: string): ParsedCall | null {
  const text = raw.replace(/[*_`~]/g, " ").replace(/[ \t]+/g, " ").trim();
  if (!text || NOT_A_CALL.test(text)) return null;
  // one call is about one coin: a message that tags several is a summary, never a trade
  const tags = new Set([...text.matchAll(/[#$]([A-Za-z][A-Za-z0-9]{1,9})\b/g)].map((m) => normSymbol(m[1]!)).filter(Boolean));
  if (tags.size > 1) return null;

  // ---- results first: "tp1 hit on $BNB", "stopped on $UNI", "closed in profit: tp3 done on $ADA", "$ADA short closed by hand" ----
  const hit = /\b(?:tp|target)\s?([1-9])(?!\d)\s*(?:hit|reached|done|erreicht|✅)/i.exec(text) ?? /(?:hit|reached)\s*(?:tp|target)\s?([1-9])(?!\d)/i.exec(text);
  if (hit) {
    const symbol = symbolIn(text);
    if (!symbol) return null;
    const idx = Number(hit[1]);
    return idx >= 3 ? { kind: "close", symbol, why: "target", ...priced(exitPrice(text)) } : { kind: "tp", symbol, idx };
  }
  if (/\b(?:sl|stop(?:\s*loss)?)\s*(?:hit|reached|triggered|getroffen)\b|\bstopped\b/i.test(text)) {
    const symbol = symbolIn(text);
    return symbol ? { kind: "close", symbol, why: "stop", ...priced(exitPrice(text)) } : null;
  }
  if (/\b(?:close[ds]?|closing|exit(?:ed)?|schlie(?:ß|ss)en|geschlossen)\b/i.test(text) && !/\b(?:entry|einstieg)\b/i.test(text)) {
    const symbol = symbolIn(text);
    return symbol ? { kind: "close", symbol, why: "close", ...priced(exitPrice(text)) } : null;
  }

  // ---- a new call: a side, a coin and at least an entry or a stop ----
  const sideM = /\b(long|short|buy|sell)\b/i.exec(text) ?? /(🟢|🔴|📈|📉)/u.exec(text);
  if (!sideM) return null;
  const sw = sideM[1]!.toLowerCase();
  const side: Side = sw === "long" || sw === "buy" || sw === "🟢" || sw === "📈" ? "LONG" : "SHORT";
  const symbol = symbolIn(text);
  if (!symbol) return null;
  const entry = after(text, /\b(?:entry|einstieg|enter|from|open(?:ed)?\s*at|price)\b|@/);
  const stop = after(text, /\b(?:sl|stop[\s-]*loss|stop)\b/);
  if (entry === undefined && stop === undefined) return null;          // talk about a side is no call: Mark's calls name their levels
  const tps = targets(text);
  // levels on the wrong side of the entry are dropped (the engine falls back to Mark's rules), never traded as given
  const okStop = stop !== undefined && (entry === undefined || (side === "LONG" ? stop < entry : stop > entry)) ? stop : undefined;
  const okTps = tps.filter((t) => entry === undefined || (side === "LONG" ? t > entry : t < entry));
  return { kind: "open", symbol, side, ...(entry !== undefined ? { entry } : {}), ...(okStop !== undefined ? { stop: okStop } : {}), tps: okTps };
}

const priced = (price: number | undefined) => (price !== undefined ? { price } : {});
