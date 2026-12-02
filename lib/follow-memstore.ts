/** In-memory FollowStore: tests and the local preview only. Production uses lib/follow-io.ts. */
import type { FollowRow, FollowStore, PaymentRow } from "./follow-api.js";
import { claimOnboardingWith, type PhxRow, type PhxStore } from "./follow-api-phx.js";

export function memStore(): FollowStore & { rows: Map<string, FollowRow>; payments: Map<string, PaymentRow>; renewals: Map<string, any> } {
  const rows = new Map<string, FollowRow>();
  const payments = new Map<string, PaymentRow>();
  const renewals = new Map<string, any>();
  const names = new Map<string, string>();
  const starts = new Map<string, number>();
  return {
    rows, payments, renewals,
    async getStart(a) { return starts.get(a) ?? null; },
    async saveStart(a, b) { if (b === null) starts.delete(a); else starts.set(a, b); },
    async swapAgent(a, expectedAgent, patch) {
      const r = rows.get(a);
      if (!r || r.agent_address !== expectedAgent || !["active", "paused", "expired"].includes(r.status)) return false;
      rows.set(a, { ...r, ...patch });
      return true;
    },
    async getName(a) { return names.get(a) ?? null; },
    async saveName(a, n) { if (n) names.set(a, n); else names.delete(a); },
    async getRenewal(a) { return renewals.get(a) ?? null; },
    async saveRenewal(a, r) { if (r) renewals.set(a, r); else renewals.delete(a); },
    async get(a) { const r = rows.get(a); return r ? { ...r } : null; },
    async savePending(r, nowIso) {
      const cur = rows.get(r.account);
      if (cur && (cur.status === "active" || cur.status === "paused")) return false;
      rows.set(r.account, { ...r, entered: {}, last_note: null, last_run_at: null, last_error: null, status: "pending", share_pct: r.share_pct ?? 100, max_daily_loss_pct: 20, consent_at: null, consent_version: null, created_at: nowIso,
        // the fee side survives a new sign-up: the rate he signed up with, where counting started, what was already settled
        fee_pct: cur?.fee_pct ?? r.fee_pct ?? 15, fee_since: cur?.fee_since ?? null, fee_hwm: cur?.fee_hwm ?? 0, fee_due_at: cur?.fee_due_at ?? null, fee_due_amount: cur?.fee_due_amount ?? 0, fee_checked_at: cur?.fee_checked_at ?? null });
      return true;
    },
    async activate(a, agentAddress, patch) {
      const r = rows.get(a);
      if (!r || r.status !== "pending" || r.agent_address !== agentAddress) return false;
      rows.set(a, { ...r, ...patch });
      return true;
    },
    async createPayment(p, nowIso) {
      for (const [k, v] of payments) if (v.account === p.account && v.status === "pending") payments.set(k, { ...v, status: "expired" });
      payments.set(`${p.account}:${p.time_ms}`, { ...p, status: "pending", note: null, created_at: nowIso, paid_at: null });
    },
    async openPayments(account, sinceIso) { return [...payments.values()].filter((v) => v.account === account && (v.status === "pending" || v.status === "expired") && v.created_at >= sinceIso).sort((a, b) => b.created_at.localeCompare(a.created_at)).map((v) => ({ ...v })); },
    async getPayment(account, timeMs) { const v = payments.get(`${account}:${timeMs}`); return v ? { ...v } : null; },
    async updatePayment(account, timeMs, patch) { const k = `${account}:${timeMs}`; const v = payments.get(k); if (v) payments.set(k, { ...v, ...patch }); },
    async findOverdue(account, ipHash, linked, nowIso) {
      for (const r of rows.values()) if (r.account !== account && r.fee_due_at && r.fee_due_at <= nowIso && ((ipHash && r.ip_hash === ipHash) || linked.includes(r.account))) return r.account;
      return null;
    },
    async paidHwm(account) { return Math.max(0, ...[...payments.values()].filter((v) => v.account === account && v.status === "paid").map((v) => v.hwm_after)); },
    async usedHashes(account) { return [...payments.values()].filter((v) => v.account === account && v.status === "paid" && v.note).map((v) => v.note!); },
    async update(a, patch) { const r = rows.get(a); if (r) rows.set(a, { ...r, ...patch }); },
    async countOpen(sinceIso, exchange = "hyperliquid") {
      return [...rows.values()].filter((r) => ((r as { exchange?: string }).exchange ?? "hyperliquid") === exchange && (r.status === "active" || r.status === "paused" || (r.status === "pending" && r.created_at >= sinceIso))).length;
    },
  };
}

/** In-memory PhxStore (Phoenix sign-ups): tests and the local preview only. Production uses lib/follow-io-phx.ts. */
export function memPhxStore(): PhxStore & { rows: Map<string, PhxRow>; used: Set<string>; oidsLeft: Map<string, number>; slots: Set<string> } {
  const slots = new Set<string>();
  const rows = new Map<string, PhxRow>();
  const used = new Set<string>();
  const oidsLeft = new Map<string, number>();
  return {
    rows, used, oidsLeft, slots,
    async get(a) { const r = rows.get(a); return r ? structuredClone(r) : null; },
    async savePending(r, nowIso, expect) {
      const cur = rows.get(r.account);
      if (expect === null ? !!cur : !cur || cur.exchange !== "phoenix" || !["pending", "expired", "revoked"].includes(cur.status) || cur.agent_address !== expect.agent_address) return false;
      rows.set(r.account, { ...r, exchange: "phoenix", status: "pending", max_daily_loss_pct: 20, entered: {}, created_at: nowIso, last_note: null, last_run_at: null, last_error: null, last_error_at: null, phx_state: {} });
      return true;
    },
    async activate(a, markKey, patch) {
      const r = rows.get(a);
      if (!r || r.status !== "pending" || r.agent_address !== markKey) return false;
      rows.set(a, { ...r, ...patch });
      return true;
    },
    async update(a, patch) { const r = rows.get(a); if (r) rows.set(a, { ...r, ...structuredClone(patch) }); },
    async countOpen(sinceIso, exchange) {
      return [...rows.values()].filter((r) => r.exchange === exchange && (r.status === "active" || r.status === "paused" || (r.status === "pending" && r.created_at >= sinceIso))).length;
    },
    async useSignature(sig) { if (used.has(sig)) return false; used.add(sig); return true; },
    async markOrdersLeft(a) { return oidsLeft.get(a) ?? 0; },
    claimOnboarding: (p) => claimOnboardingWith(async (k) => { if (slots.has(k)) return false; slots.add(k); return true; }, async (k) => { slots.delete(k); }, p),
    async releaseOnboarding(keys) { for (const k of keys) slots.delete(k); },
  };
}
