/**
 * Phoenix customers in the trading loop: what is kept between runs (mark_followers.phx_state) and the owner's texts. PURE: no network, no database.
 * The wiring is in lib/followers-io.ts.
 *
 * Runs are minutes apart. Without this state a new port would forget Mark's tombstones and grace counters (an order that is really gone would
 * never collect its two absent reads, one bad read could look like "no stop"), the stops that were sent but not seen yet (a second stop would be
 * placed), and the start of the day (the daily loss limit would start from zero on every run).
 */
import type { PhxDayStart, PhxPending, PhxRegEntry } from "./phxexec-io.js";

export type PhxState = { registry?: PhxRegEntry[]; pending?: PhxPending[]; day?: PhxDayStart };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The stored state, read defensively: a damaged part is dropped (empty), never a crash. Entries that are not readable are skipped one by one. */
export function phxStateOf(raw: unknown): PhxState {
  if (!isObj(raw)) return {};
  const out: PhxState = {};
  if (Array.isArray(raw.registry)) {
    const r = raw.registry.filter((e): e is PhxRegEntry => isObj(e) && typeof e.realId === "string" && Number.isFinite(Number(e.callId)) && Number.isFinite(Number(e.absentReads)));
    if (r.length) out.registry = r.map((e) => ({ ...e }));
  }
  if (Array.isArray(raw.pending)) {
    const p = raw.pending.filter((e): e is PhxPending => isObj(e) && typeof e.symbol === "string" && (e.kind === "sl" || e.kind === "tp") && typeof e.ticks === "string" && Array.isArray(e.before) && Number.isFinite(Number(e.atMs)));
    if (p.length) out.pending = p.map((e) => ({ ...e, before: [...e.before] }));
  }
  const d = raw.day;
  if (isObj(d) && typeof d.day === "string" && Number.isFinite(Number(d.equityUsd)) && Number.isFinite(Number(d.atMs))) out.day = { day: d.day, equityUsd: Number(d.equityUsd), atMs: Number(d.atMs) };
  return out;
}

/**
 * The port's hooks for the stored state. Every change saves the WHOLE state (registry incl. `seen` and `alerted`, pending list, day start) in one
 * write, so the three parts can never be saved from different moments. A failed save throws (the port then fails closed for that step).
 */
export function phxPersistHooks(initial: PhxState, save: (s: PhxState) => Promise<void>, oids: Set<string>) {
  // the oid table (mark_follow_oids) is the ONLY source of what is Mark's: a registry entry whose id is not in it was forgotten (its row was
  // deleted, but the registry write after it may have failed) and is dropped here, so it can never come back as Mark's
  const registry = (initial.registry ?? []).filter((e) => oids.has(e.realId)).map((e) => ({ ...e }));
  const cur: PhxState = { ...initial, registry };
  // writes go out strictly one after the other, in call order, each with the state as it was when it was asked for
  let chain: Promise<void> = Promise.resolve();
  const put = (): Promise<void> => {
    const snap: PhxState = JSON.parse(JSON.stringify(cur));
    const p = chain.then(() => save(snap));
    chain = p.catch(() => undefined);
    return p;
  };
  return {
    registryIn: registry.map((e) => ({ ...e })),
    pendingIn: (initial.pending ?? []).map((p) => ({ ...p, before: [...p.before] })),
    dayIn: initial.day ? { ...initial.day } : undefined,
    onRegistry: async (entries: PhxRegEntry[]) => { cur.registry = entries.map((e) => ({ ...e })); await put(); },
    onPending: async (pending: PhxPending[]) => { cur.pending = pending.map((p) => ({ ...p, before: [...p.before] })); await put(); },
    onDay: async (d: PhxDayStart) => { cur.day = { ...d }; await put(); },
  };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** A Solana address shortened to its first 4 and last 4 characters, exact case (never the whole address in the owner's chat). */
export const shortAccount = (a: string): string => (a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : "?");

/** The owner's message for something the Phoenix port must tell him (an order in Mark's slot that reads differently, a stop that vanished). */
export const phxAlertText = (account: string, text: string): string =>
  `🚨 <b>Phoenix-Gast ${shortAccount(account)}</b>: Hinweis von Marks Phoenix-Anbindung. Bitte prüfen.\n${esc(text)}`;

/** The owner's message when a Phoenix customer took Mark's permission away (position authority is no longer Mark). Said once: the row is then revoked. */
export const phxRevokedText = (account: string): string =>
  `🔒 <b>Phoenix-Gast ${shortAccount(account)}</b>: Marks Berechtigung wurde in Phoenix entzogen (Mark ist nicht mehr Position Authority). Status auf „revoked“ gesetzt, Mark platziert nichts mehr. Mark kann auf diesem Konto keine seiner offenen Positionen mehr verwalten (kein Stop nachziehen, kein Take Profit, kein Schließen). Der Kunde muss sie selbst schließen. Bitte ihm Bescheid geben.`;

/** mark_config key: when the owner was last told that the shared Phoenix fee payer is low (ms). */
export const PHX_FEEPAYER_ALERT_KEY = "phx_feepayer_alert_at";
export const PHX_FEEPAYER_ALERT_EVERY_MS = 3_600_000;
/** The owner's message when the shared fee payer has too little SOL. Global (one fee payer for every Phoenix customer), at most once per hour. */
export const phxFeePayerLowText = (detail: string): string =>
  `⛽ <b>Phoenix Fee Payer</b>: zu wenig SOL (${esc(detail.slice(0, 80))}). Mark sendet auf Phoenix keine Orders, bis er aufgeladen ist (mindestens 0,01 SOL, besser mehr). Der Betreiber lädt den Fee Payer selbst mit SOL auf. Nächster Hinweis frühestens in einer Stunde.`;
export const isPhxFeePayerLow = (x: unknown): boolean => /fee payer low/i.test(String((x as Error)?.message ?? x));

/** mark_config key: when the owner was last told that the builder fee registered on chain differs from the configured one (ms). */
export const PHX_BUILDERFEE_ALERT_KEY = "phx_builderfee_alert_at";
export const PHX_BUILDERFEE_ALERT_EVERY_MS = 3_600_000;
/** The owner's message when the Flight builder's fee on chain is not the configured one (or unreadable). Global, at most once per hour. No key material. */
export const phxBuilderFeeText = (detail: string): string =>
  `🛑 <b>Phoenix Builder-Gebühr</b>: Die on-chain registrierte Flight-Gebühr von Marks Builder weicht von der eingestellten ab (${esc(detail.slice(0, 120))}). ` +
  `Neue Phoenix-Einstiege sind gestoppt. Offene Trades werden weiter geschützt und geschlossen, dann ohne Builder-Gebühr. ` +
  `Bitte auf flight.phoenix.trade prüfen, ob die Gebühr des Builders 5 bps ist (PHX_FEE_BPS), und nur selbst ändern. Nächster Hinweis frühestens in einer Stunde.`;
