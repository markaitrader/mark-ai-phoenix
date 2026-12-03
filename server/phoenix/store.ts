/**
 * PhxStore (lib/follow-api-phx.ts) over Prisma. Same semantics as memPhxStore (lib/follow-memstore.ts): first writer wins on a
 * pending sign-up, compare-and-set on activation, one signature one action.
 */
import { Prisma, type Follower } from "@prisma/client";
import { claimOnboardingWith, type PhxRow, type PhxStore } from "../../lib/follow-api-phx.js";
import { db } from "../db.js";

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const date = (s: string | null | undefined) => (s ? new Date(s) : null);

export function rowOf(f: Follower): PhxRow {
  return {
    account: f.account, exchange: f.exchange === "hyperliquid" ? "hyperliquid" : "phoenix", agent_address: f.agentAddress, agent_key_enc: f.agentKeyEnc,
    status: f.status as PhxRow["status"], share_pct: f.sharePct, max_daily_loss_pct: f.maxDailyLossPct, leverage: f.leverage, leverage_ack_at: iso(f.leverageAckAt),
    entered: (f.entered && typeof f.entered === "object" ? f.entered : {}) as Record<string, number>, consent_at: iso(f.consentAt), consent_version: f.consentVersion,
    created_at: f.createdAt.toISOString(), last_note: f.lastNote, last_run_at: iso(f.lastRunAt), last_error: f.lastError, last_error_at: iso(f.lastErrorAt), phx_state: f.phxState,
  };
}

/** A PhxRow patch as a Prisma update. Only the fields the API writes. */
export function patchOf(p: Partial<PhxRow>): Prisma.FollowerUpdateInput {
  const u: Prisma.FollowerUpdateInput = {};
  if (p.agent_address !== undefined) u.agentAddress = p.agent_address;
  if (p.agent_key_enc !== undefined) u.agentKeyEnc = p.agent_key_enc;
  if (p.status !== undefined) u.status = p.status;
  if (p.share_pct !== undefined) u.sharePct = p.share_pct;
  if (p.max_daily_loss_pct !== undefined) u.maxDailyLossPct = p.max_daily_loss_pct;
  if (p.leverage !== undefined) u.leverage = p.leverage;
  if (p.leverage_ack_at !== undefined) u.leverageAckAt = date(p.leverage_ack_at);
  if (p.entered !== undefined) u.entered = p.entered as Prisma.InputJsonValue;
  if (p.consent_at !== undefined) u.consentAt = date(p.consent_at);
  if (p.consent_version !== undefined) u.consentVersion = p.consent_version;
  if (p.last_note !== undefined) u.lastNote = p.last_note;
  if (p.last_run_at !== undefined) u.lastRunAt = date(p.last_run_at);
  if (p.last_error !== undefined) u.lastError = p.last_error;
  if (p.last_error_at !== undefined) u.lastErrorAt = date(p.last_error_at);
  if (p.phx_state !== undefined) u.phxState = (p.phx_state ?? {}) as Prisma.InputJsonValue;
  return u;
}

const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

export function prismaPhxStore(): PhxStore {
  return {
    async get(account) {
      const f = await db.follower.findUnique({ where: { account } });
      return f ? rowOf(f) : null;
    },
    async savePending(r, nowIso, expect) {
      const data = {
        agentAddress: r.agent_address, agentKeyEnc: r.agent_key_enc, status: "pending", sharePct: r.share_pct, maxDailyLossPct: 20, leverage: r.leverage ?? 5,
        leverageAckAt: date(r.leverage_ack_at ?? null), consentVersion: r.consent_version, consentAt: date(r.consent_at), entered: {}, phxState: {},
        createdAt: new Date(nowIso), lastNote: null, lastRunAt: null, lastError: null, lastErrorAt: null,
      };
      if (expect === null) {
        try { await db.follower.create({ data: { account: r.account, exchange: "phoenix", ...data } }); return true; }
        catch (e) { if (isUnique(e)) return false; throw e; }
      }
      const n = await db.follower.updateMany({
        where: { account: r.account, exchange: "phoenix", status: { in: ["pending", "expired", "revoked"] }, agentAddress: expect.agent_address },
        data,
      });
      return n.count === 1;
    },
    async activate(account, markKey, patch) {
      const n = await db.follower.updateMany({ where: { account, status: "pending", agentAddress: markKey }, data: patchOf(patch) as Prisma.FollowerUpdateManyMutationInput });
      return n.count === 1;
    },
    async update(account, patch) {
      await db.follower.updateMany({ where: { account }, data: patchOf(patch) as Prisma.FollowerUpdateManyMutationInput });
    },
    async countOpen(sinceIso, exchange) {
      return db.follower.count({
        where: { exchange, OR: [{ status: { in: ["active", "paused"] } }, { status: "pending", createdAt: { gte: new Date(sinceIso) } }] },
      });
    },
    async useSignature(signature, untilMs) {
      await db.usedSignature.deleteMany({ where: { untilMs: { lt: BigInt(Date.now()) } } }).catch(() => undefined);
      try { await db.usedSignature.create({ data: { signature, untilMs: BigInt(Math.floor(untilMs)) } }); return true; }
      catch (e) { if (isUnique(e)) return false; throw e; }
    },
    async markOrdersLeft(account) {
      return db.markOrder.count({ where: { account } });
    },
    claimOnboarding: (p) => claimOnboardingWith(
      async (key) => { try { await db.onboardingSlot.create({ data: { key } }); return true; } catch (e) { if (isUnique(e)) return false; throw e; } },
      async (key) => { await db.onboardingSlot.deleteMany({ where: { key } }); },
      p,
    ),
    async releaseOnboarding(keys) {
      await db.onboardingSlot.deleteMany({ where: { key: { in: keys } } });
    },
  };
}
