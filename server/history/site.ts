/**
 * Mark's published record (markaitrader.com/api/site): every call since the start of his challenge and his equity curve. Imported into the
 * database for the chart and the feed. NEVER traded: only a live call from the Telegram group places orders.
 *
 * A call the Telegram group already gave us (same coin, side and entry) stays the Telegram one: it takes the site's progress (targets, close,
 * result), so a close message the group missed still closes Mark's trades (the reconcile loop, server/trading/reconcile.ts). Never added twice.
 */
import { db } from "../db.js";

export const SITE_CHAT = "markaitrader.com";
const SITE_URL = (process.env.MARK_SITE_URL ?? "https://markaitrader.com").replace(/\/$/, "");

export type SiteCall = {
  id: number; symbol: string; side: "LONG" | "SHORT"; entry: number; stop: number; tp?: number[]; hit?: number; status: string; result?: string;
  opened: string; closed: string | null; exit: number | null; usd: number | null; challenge?: boolean;
};
export type Site = { calls: SiteCall[]; curve: { t: number; eq: number }[] };

const ok = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/** The calls that can be stored: readable levels, a known side, a time. PURE. */
export function siteCalls(raw: unknown): SiteCall[] {
  const calls = (raw as { calls?: unknown })?.calls;
  if (!Array.isArray(calls)) return [];
  return calls.filter((c): c is SiteCall =>
    !!c && Number.isInteger(c.id) && typeof c.symbol === "string" && (c.side === "LONG" || c.side === "SHORT") && ok(c.entry) && ok(c.stop) && !Number.isNaN(Date.parse(c.opened)));
}
export function siteCurve(raw: unknown): { t: number; eq: number }[] {
  const curve = (raw as { curve?: unknown })?.curve;
  if (!Array.isArray(curve)) return [];
  return curve.filter((p) => p && Number.isFinite(p.t) && ok(p.eq)).sort((a, b) => a.t - b.t);
}

/** The same call: coin, side, entry within 0.1 % (the group rounds it) and opened within 6 hours of each other. PURE. */
export const sameCall = (a: { symbol: string; side: string; entry: number; openedAt: Date }, b: { symbol: string; side: string; entry: number; opened: string }) =>
  a.symbol === b.symbol.toUpperCase() && a.side === b.side && Math.abs(a.entry / b.entry - 1) < 1e-3 && Math.abs(a.openedAt.getTime() - Date.parse(b.opened)) < 6 * 3_600_000;

/**
 * What the group's copy of a call learns from Mark's published record: targets reached, his result, and that it closed (a close message the
 * group never got). Never reopens a call, never moves a target back. null = nothing new. PURE.
 */
export function sitePatch(tg: { status: string; hitIdx: number; pnlUsd: number | null }, c: SiteCall) {
  const patch: { hitIdx?: number; status?: string; closedAt?: Date | null; closePx?: number | null; closeWhy?: string; pnlUsd?: number | null } = {};
  if ((c.hit ?? 0) > tg.hitIdx) patch.hitIdx = c.hit!;
  if (tg.status === "open" && c.status !== "open") Object.assign(patch, { status: "closed", closedAt: c.closed ? new Date(c.closed) : new Date(), closePx: c.exit, closeWhy: c.status });
  if (c.usd !== null && c.usd !== tg.pnlUsd) patch.pnlUsd = c.usd;
  return Object.keys(patch).length ? patch : null;
}

export async function importSite(): Promise<{ calls: number; curve: number } | null> {
  let raw: unknown;
  try {
    const r = await fetch(`${SITE_URL}/api/site`, { headers: { accept: "application/json" } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    raw = await r.json();
  } catch (e) { console.warn("[history] markaitrader.com not readable:", String((e as Error)?.message ?? e).slice(0, 120)); return null; }
  const calls = siteCalls(raw), curve = siteCurve(raw);

  const telegram = await db.call.findMany({ where: { source: "telegram" } });
  for (const c of calls) {
    const tg = telegram.find((t) => sameCall(t, c));
    if (tg) {
      // the group's copy stays the one (Mark may hold it on customers' accounts): it takes the site's progress, the site's copy is never added
      const patch = sitePatch(tg, c);
      if (patch) await db.call.update({ where: { id: tg.id }, data: patch });
      await db.call.deleteMany({ where: { chatId: SITE_CHAT, messageId: c.id } });
      continue;
    }
    const data = {
      symbol: c.symbol.toUpperCase(), side: c.side, entry: c.entry, stop: c.stop, tp1: c.tp?.[0] ?? null, tp2: c.tp?.[1] ?? null, tp3: c.tp?.[2] ?? null,
      hitIdx: c.hit ?? 0, status: c.status === "open" ? "open" : "closed", openedAt: new Date(c.opened), closedAt: c.closed ? new Date(c.closed) : null,
      closePx: c.exit, closeWhy: c.status === "open" ? null : c.status, pnlUsd: c.usd, source: "site",
    };
    await db.call.upsert({
      where: { chatId_messageId: { chatId: SITE_CHAT, messageId: c.id } },
      create: { chatId: SITE_CHAT, messageId: c.id, raw: `markaitrader.com call #${c.id}`, ...data },
      update: data,
    });
  }

  if (curve.length >= 2) {
    await db.$transaction([
      db.equitySnapshot.deleteMany({ where: { source: "site" } }),
      db.equitySnapshot.createMany({ data: curve.map((p) => ({ source: "site", at: new Date(p.t), equityUsd: p.eq })) }),
    ]);
  }
  return { calls: calls.length, curve: curve.length };
}

/** Imports now (the promise) and again every `everyMs`, so results and new calls keep coming in. */
export function startSiteImport(everyMs = 10 * 60_000): Promise<unknown> {
  const run = () => importSite().then((r) => r && console.log(`[history] markaitrader.com: ${r.calls} calls, ${r.curve} curve points`), () => undefined);
  setInterval(() => void run(), everyMs);
  return run();
}
