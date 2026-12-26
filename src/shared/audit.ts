import { db } from './db';
import { createHash } from 'crypto';

interface AuditEntry {
  actor: { type: string; id: string };
  action: string;
  entity: string;
  entityId: string;
  before?: unknown;
  after?: unknown;
}

/** B02: canonical JSON — recursively sort object keys so JSONB round-trips don't break the hash.
 *  Dates are hashed as ISO strings (matching how Prisma serializes them into JSONB),
 *  and keys whose value is `undefined` are dropped (JSON.stringify drops them on write). */
function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']';
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort().filter((k) => obj[k] !== undefined);
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

/** JSON-safe clone used when persisting before/after so the stored JSONB matches the hashed payload. */
function jsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(obj)) {
      if (obj[k] !== undefined) out[k] = jsonSafe(obj[k]);
    }
    return out;
  }
  return value;
}

function buildPayload(e: AuditEntry, createdAt: Date): string {
  return canonicalJson({
    actorType: e.actor.type,
    actorId: e.actor.id,
    action: e.action,
    entity: e.entity,
    entityId: e.entityId,
    before: e.before ?? null,
    after: e.after ?? null,
    createdAt: createdAt.toISOString(),
  });
}

export const audit = {
  async log(e: AuditEntry) {
    return db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(777)`;
      const last = await tx.auditLog.findFirst({
        orderBy: { id: 'desc' },
        select: { hash: true },
      });
      const prevHash = last?.hash ?? 'GENESIS';
      const createdAt = new Date();
      const payload = buildPayload(e, createdAt);
      const hash = createHash('sha256').update(prevHash + payload).digest('hex');
      return tx.auditLog.create({
        data: {
          actorType: e.actor.type,
          actorId: e.actor.id,
          action: e.action,
          entity: e.entity,
          entityId: e.entityId,
          before: jsonSafe(e.before) as never,
          after: jsonSafe(e.after) as never,
          prevHash,
          hash,
          createdAt,
        },
      });
    });
  },

  async verify(): Promise<{ ok: boolean; firstMismatch?: string }> {
    const logs = await db.auditLog.findMany({ orderBy: { id: 'asc' } });
    let prevHash = 'GENESIS';
    for (const log of logs) {
      const payload = buildPayload(
        {
          actor: { type: log.actorType, id: log.actorId },
          action: log.action,
          entity: log.entity,
          entityId: log.entityId,
          before: log.before,
          after: log.after,
        },
        log.createdAt,
      );
      const expected = createHash('sha256').update(prevHash + payload).digest('hex');
      if (expected !== log.hash) {
        // B02: return string not BigInt
        return { ok: false, firstMismatch: log.id.toString() };
      }
      prevHash = log.hash;
    }
    return { ok: true };
  },
};
