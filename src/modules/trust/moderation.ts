import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { audit } from '../../shared/audit';
import { notify } from '../../shared/notify';
import { paginate, decodeCursor, encodeCursor } from '../../shared/pagination';
import { invalidateUserSessions } from '../../shared/auth';
import { cleanText } from '../listings/create';
import { REASON_CODES } from './reports';

// Re-export so tests can import evaluateAutoHide from moderation
export { evaluateAutoHide } from './reports';

// ─── Admin listing moderation ─────────────────────────────────────────────────

export async function adminGetListings(query: {
  q?: string; status?: string; categoryId?: string; ownerId?: string;
  cursor?: string; limit?: number;
}) {
  const offset = query.cursor ? decodeCursor(query.cursor).o : 0;
  const limit = Math.min(query.limit ?? 20, 50);
  const where: Record<string, unknown> = { deletedAt: null };
  if (query.status) where.status = query.status;
  if (query.categoryId) where.categoryId = query.categoryId;
  if (query.ownerId) where.ownerId = query.ownerId;
  if (query.q) {
    where.OR = [
      { title: { contains: query.q, mode: 'insensitive' } },
      { id: query.q },
    ];
  }
  const listings = await db.listing.findMany({
    where: where as never,
    orderBy: { createdAt: 'desc' },
    skip: offset,
    take: limit + 1,
    include: { owner: { select: { id: true, fullName: true, email: true, fraudScore: true } }, category: { select: { nameEn: true } } },
  });
  const items = listings.map((l) => ({
    id: l.id,
    title: l.title,
    status: l.status,
    riskScore: l.riskScore,
    categoryName: l.category.nameEn,
    owner: l.owner,
    publishedAt: l.publishedAt,
    createdAt: l.createdAt,
  }));
  return paginate(items, limit, offset);
}

export async function adminGetListing(listingId: string) {
  const listing = await db.listing.findUnique({
    where: { id: listingId },
    include: {
      owner: { select: { id: true, fullName: true, email: true, fraudScore: true, status: true } },
      category: true,
      media: { orderBy: [{ isCover: 'desc' }, { position: 'asc' }] },
    },
  });
  if (!listing || listing.deletedAt) throw E.notFound();

  const history = await db.moderationAction.findMany({
    where: { targetType: 'LISTING', targetId: listingId },
    orderBy: { createdAt: 'desc' },
    take: 20,
  });

  return { ...listing, moderationHistory: history };
}

// Transition table for admin listing actions (invalid combos -> 409 INVALID_STATE)
const LISTING_TRANSITIONS: Record<string, string[]> = {
  HIDE: ['ACTIVE'],
  SUSPEND: ['ACTIVE', 'HIDDEN'],
  RESTORE: ['HIDDEN', 'AUTO_HIDDEN', 'SUSPENDED'],
  APPROVE: ['PENDING_REVIEW'],
};

export async function adminModerateListing(listingId: string, adminId: string, action: string, input: {
  reasonCode?: string; note?: string; title?: string; description?: string; price?: number;
}) {
  // EDIT requires reasonCode; all other non-APPROVE actions also require it
  if (!input.reasonCode && action !== 'APPROVE') throw E.badRequest('VALIDATION_ERROR');
  if (input.reasonCode && !REASON_CODES.includes(input.reasonCode as never)) throw E.badRequest('VALIDATION_ERROR');

  const listing = await db.listing.findUnique({ where: { id: listingId }, select: { status: true, ownerId: true, title: true, deletedAt: true } });
  if (!listing || listing.deletedAt) throw E.notFound();

  const reasonCode = input.reasonCode ?? 'OTHER';
  let newStatus = listing.status;

  if (action === 'DELETE') {
    const updated = await db.listing.updateMany({ where: { id: listingId, deletedAt: null }, data: { deletedAt: new Date(), statusReason: reasonCode } });
    if (updated.count === 0) throw E.conflict('INVALID_STATE');
  } else if (action === 'EDIT') {
    if (input.price !== undefined && input.price < 0) throw E.badRequest('VALIDATION_ERROR');
    if (input.title !== undefined && (cleanText(input.title).length < 3 || cleanText(input.title).length > 200)) throw E.badRequest('VALIDATION_ERROR');
    if (input.description !== undefined && (cleanText(input.description).length < 10 || cleanText(input.description).length > 5000)) throw E.badRequest('VALIDATION_ERROR');
    const data: Record<string, unknown> = {};
    if (input.title) data.title = cleanText(input.title);
    if (input.description) data.description = cleanText(input.description);
    if (input.price !== undefined) data.price = input.price;
    await db.listing.update({ where: { id: listingId }, data: data as never });
    setImmediate(() => { import('../listings/scan').then((m) => m.scanListing(listingId)).catch(() => {}); });
  } else {
    const allowedFrom = LISTING_TRANSITIONS[action];
    if (!allowedFrom) throw E.badRequest('VALIDATION_ERROR');
    if (!allowedFrom.includes(listing.status)) throw E.conflict('INVALID_STATE');
    newStatus = action === 'HIDE' ? 'HIDDEN'
      : action === 'SUSPEND' ? 'SUSPENDED'
      : action === 'RESTORE' ? 'ACTIVE'
      : 'ACTIVE'; // APPROVE
    const updated = await db.listing.updateMany({
      where: { id: listingId, status: listing.status, deletedAt: null },
      data: { status: newStatus, statusReason: action === 'RESTORE' || action === 'APPROVE' ? null : reasonCode },
    });
    if (updated.count === 0) throw E.conflict('INVALID_STATE');
  }

  const actionRow = await db.moderationAction.create({
    data: { adminId, targetType: 'LISTING', targetId: listingId, action: action.toUpperCase(), reasonCode, note: input.note },
  });

  await db.report.updateMany({
    where: { targetType: 'LISTING', targetId: listingId, status: 'OPEN' },
    data: { status: 'ACTIONED', resolvedBy: adminId, resolvedAt: new Date() },
  });

  await audit.log({
    actor: { type: 'ADMIN', id: adminId },
    action: `LISTING_${action.toUpperCase()}`,
    entity: 'Listing',
    entityId: listingId,
    before: { status: listing.status },
    after: { status: newStatus, reasonCode },
  });

  // DELETE (and any action that hides the listing from users) must notify the owner
  const notifyOwner = action !== 'EDIT' && (newStatus !== listing.status || action === 'DELETE');
  if (notifyOwner) {
    const { env } = await import('../../config/env');
    const appealRoute = `${env.PUBLIC_WEB_URL}/appeals`;
    await notify(listing.ownerId, 'listing_status', { title: listing.title, reason: reasonCode }, {
      dedupeKey: `ls:${actionRow.id}`,
      data: { listingId, status: newStatus, reasonCode, appealRoute, moderationActionId: actionRow.id },
    });
  }
  if (action !== 'EDIT' && newStatus !== listing.status) {
    const { onListingStatusChanged } = await import('../listings/hooks');
    await onListingStatusChanged(listingId, listing.status, newStatus).catch(() => {});
  }

  return { ok: true };
}

export async function adminGetModerationFeed(cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const listings = await db.listing.findMany({
    where: { deletedAt: null },
    orderBy: { createdAt: 'desc' },
    skip: offset,
    take: limit + 1,
    select: { id: true, title: true, status: true, riskScore: true, createdAt: true, ownerId: true },
  });
  return paginate(listings, limit, offset);
}

export async function adminGetFlagged() {
  const fraudAlert = await (await import('../../shared/settings')).settings.get<number>('fraud.alert', 70);
  // Fetch candidates by risk score OR by having any scan output, then refine in JS —
  // the async scan may overwrite riskScore after tests set it directly, but scan flags persist.
  const [listingRows, users, pending] = await Promise.all([
    db.listing.findMany({
      where: {
        deletedAt: null,
        status: { notIn: ['ARCHIVED'] },
        OR: [{ riskScore: { gte: fraudAlert } }, { scan: { not: null as never } }],
      },
      select: { id: true, title: true, riskScore: true, status: true, scan: true },
      take: 200,
      orderBy: { createdAt: 'desc' },
    }),
    db.user.findMany({
      where: { fraudScore: { gte: fraudAlert }, deletedAt: null },
      select: { id: true, fullName: true, email: true, fraudScore: true },
      take: 50,
    }),
    db.listing.findMany({
      where: { status: 'PENDING_REVIEW', deletedAt: null },
      select: { id: true, title: true, createdAt: true },
      take: 50,
    }),
  ]);
  const listings = listingRows
    .filter((l) => {
      if (l.riskScore >= fraudAlert) return true;
      const flags = (l.scan as { flags?: unknown[] } | null)?.flags;
      return Array.isArray(flags) && flags.length > 0;
    })
    .slice(0, 50)
    .map((l) => ({ id: l.id, title: l.title, riskScore: l.riskScore, status: l.status }));
  return { listings, users, pendingReview: pending };
}

// ─── User sanctions ───────────────────────────────────────────────────────────

export async function adminSuspendUser(targetId: string, adminId: string, input: {
  reasonCode: string; days?: number; ban?: boolean;
}) {
  if (!REASON_CODES.includes(input.reasonCode as never)) throw E.badRequest('VALIDATION_ERROR');
  if (targetId === adminId) throw E.rule('CANNOT_SANCTION_SELF');

  const user = await db.user.findUnique({ where: { id: targetId }, select: { status: true, statusReason: true, email: true } });
  if (!user) throw E.notFound();

  const isAdmin = await db.adminUser.findFirst({ where: { id: targetId } });
  if (isAdmin) throw E.forbidden();

  const statusUntil = input.ban ? null : (input.days ? new Date(Date.now() + input.days * 86400000) : null);
  const statusReason = input.ban ? 'BANNED' : input.reasonCode;

  await db.user.update({ where: { id: targetId }, data: { status: 'SUSPENDED', statusReason, statusUntil } });

  if (input.ban) {
    await db.listing.updateMany({
      where: { ownerId: targetId, status: 'ACTIVE', deletedAt: null },
      data: { status: 'HIDDEN', statusReason: 'BAN' },
    });
  }

  await db.session.updateMany({ where: { userId: targetId, revokedAt: null }, data: { revokedAt: new Date() } });
  invalidateUserSessions(targetId);

  const action = input.ban ? 'BAN_USER' : 'SUSPEND_USER';
  const sanctionAction = await db.moderationAction.create({
    data: { adminId, targetType: 'USER', targetId, action, reasonCode: input.reasonCode },
  });

  // Suspend/ban notifications reach the user by email as well as in-app
  if (user.email) {
    const { sendEmail } = await import('../../shared/email');
    sendEmail(user.email, 'Account suspended', `Your account was ${input.ban ? 'banned' : 'suspended'}: ${input.reasonCode}`)
      .catch((e) => console.error('[moderation] suspend email error:', e));
  }
  await notify(targetId, 'account_suspended', { reason: input.reasonCode }, {
    dedupeKey: `as:${sanctionAction.id}`,
    data: { reasonCode: input.reasonCode, ban: !!input.ban, moderationActionId: sanctionAction.id },
  });

  await audit.log({
    actor: { type: 'ADMIN', id: adminId },
    action,
    entity: 'User',
    entityId: targetId,
    before: { status: user.status },
    after: { status: 'SUSPENDED', statusReason, statusUntil },
  });

  return { ok: true };
}

export async function adminRestoreUser(targetId: string, adminId: string) {
  const user = await db.user.findUnique({ where: { id: targetId }, select: { status: true, statusReason: true } });
  if (!user) throw E.notFound();
  // Only suspended (incl. banned) users can be restored
  if (user.status !== 'SUSPENDED') throw E.conflict('INVALID_STATE');

  const wasBanned = user.statusReason === 'BANNED';
  await db.user.update({ where: { id: targetId }, data: { status: 'ACTIVE', statusReason: null, statusUntil: null } });

  if (wasBanned) {
    await db.listing.updateMany({
      where: { ownerId: targetId, status: 'HIDDEN', statusReason: 'BAN', deletedAt: null },
      data: { status: 'ACTIVE', statusReason: null },
    });
  }

  const restoreAction = await db.moderationAction.create({
    data: { adminId, targetType: 'USER', targetId, action: 'RESTORE_USER', reasonCode: 'OTHER' },
  });

  await audit.log({
    actor: { type: 'ADMIN', id: adminId },
    action: 'USER_RESTORED',
    entity: 'User',
    entityId: targetId,
    before: { status: user.status },
    after: { status: 'ACTIVE' },
  });

  await notify(targetId, 'account_restored', {}, {
    dedupeKey: `ar:${restoreAction.id}`,
    data: { moderationActionId: restoreAction.id },
  });

  return { ok: true };
}

export async function adminRevokeSessions(targetId: string, adminId: string) {
  await db.session.updateMany({ where: { userId: targetId, revokedAt: null }, data: { revokedAt: new Date() } });
  invalidateUserSessions(targetId);
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'USER_SESSIONS_REVOKED', entity: 'User', entityId: targetId });
  return { ok: true };
}

export async function liftExpiredSuspensions(): Promise<void> {
  const now = new Date();
  const expired = await db.user.findMany({
    where: { status: 'SUSPENDED', statusUntil: { lt: now }, statusReason: { not: 'BANNED' } },
    select: { id: true },
    take: 100,
  });
  for (const u of expired) {
    await db.user.updateMany({
      where: { id: u.id, status: 'SUSPENDED', statusUntil: { lt: now } },
      data: { status: 'ACTIVE', statusReason: null, statusUntil: null },
    });
    await notify(u.id, 'account_restored', {}, { dedupeKey: `ar:${u.id}:${now.toISOString().slice(0, 10)}` });
  }
  if (expired.length > 0) console.log(`[cron] Lifted ${expired.length} expired suspensions`);
}

// ─── User-facing moderation discovery ────────────────────────────────────────

/** Actions against the caller's own listings, profile and reviews — user-safe DTO. */
export async function getMyModerationActions(userId: string, cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const rows = await db.$queryRaw<Array<{
    id: string; targetType: string; targetId: string; action: string;
    reasonCode: string; createdAt: Date; appealStatus: string | null;
  }>>`
    SELECT "id", "targetType", "targetId", "action", "reasonCode", "createdAt", "appealStatus"
    FROM "ModerationAction"
    WHERE (
      ("targetType" = 'USER' AND "targetId" = ${userId})
      OR ("targetType" = 'LISTING' AND EXISTS (
        SELECT 1 FROM "Listing" l WHERE l."id" = "ModerationAction"."targetId" AND l."ownerId" = ${userId}
      ))
      OR ("targetType" = 'REVIEW' AND EXISTS (
        SELECT 1 FROM "Review" r WHERE r."id" = "ModerationAction"."targetId" AND r."reviewerId" = ${userId}
      ))
    )
    ORDER BY "createdAt" DESC
    LIMIT ${limit + 1} OFFSET ${offset}
  `;
  const hasMore = rows.length > limit;
  const items = (hasMore ? rows.slice(0, limit) : rows).map((r) => ({
    id: r.id,
    targetType: r.targetType,
    targetId: r.targetId,
    action: r.action,
    reasonCode: r.reasonCode,
    createdAt: r.createdAt,
    appealable: APPEALABLE_ACTIONS.includes(r.action) && r.appealStatus === null,
    appealStatus: r.appealStatus,
  }));
  return { data: items, items, nextCursor: hasMore ? encodeCursor({ o: offset + limit }) : null, hasMore };
}

// ─── Appeals ──────────────────────────────────────────────────────────────────

// Only sanctioning actions can be appealed
export const APPEALABLE_ACTIONS = ['HIDE', 'AUTO_HIDE', 'SUSPEND', 'DELETE', 'BAN_USER', 'SUSPEND_USER'];

export async function createAppeal(userId: string, input: { moderationActionId: string; message: string }) {
  const action = await db.moderationAction.findUnique({ where: { id: input.moderationActionId } });
  if (!action) throw E.notFound();
  if (action.appealStatus) throw E.conflict('ALREADY_APPEALED');

  // Only sanctioning actions can be appealed
  if (!APPEALABLE_ACTIONS.includes(action.action)) throw E.badRequest('NOT_APPEALABLE');

  // Verify ownership — non-owners learn nothing (404)
  const ownerId = await _getTargetOwner(action.targetType, action.targetId);
  if (ownerId !== userId) throw E.notFound();

  // Atomic: use updateMany to prevent parallel duplicates
  const updated = await db.moderationAction.updateMany({
    where: { id: input.moderationActionId, appealStatus: null },
    data: { appealMessage: input.message.slice(0, 1000), appealStatus: 'OPEN', appealAt: new Date() },
  });
  if (updated.count === 0) throw E.conflict('ALREADY_APPEALED');

  return { ok: true };
}

export async function getMyAppeals(userId: string, cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  // Ownership resolved in SQL: the sanctioned user, or the owner of the targeted listing
  const rows = await db.$queryRaw<Array<{
    id: string; targetType: string; targetId: string; action: string; reasonCode: string;
    appealMessage: string | null; appealStatus: string | null; appealAt: Date | null; createdAt: Date;
  }>>`
    SELECT "id", "targetType", "targetId", "action", "reasonCode",
           "appealMessage", "appealStatus", "appealAt", "createdAt"
    FROM "ModerationAction"
    WHERE "appealStatus" IS NOT NULL
      AND (
        ("targetType" = 'USER' AND "targetId" = ${userId})
        OR ("targetType" = 'LISTING' AND EXISTS (
          SELECT 1 FROM "Listing" l WHERE l."id" = "ModerationAction"."targetId" AND l."ownerId" = ${userId}
        ))
      )
    ORDER BY "appealAt" DESC
    LIMIT ${limit + 1} OFFSET ${offset}
  `;
  const hasMore = rows.length > limit;
  const items = (hasMore ? rows.slice(0, limit) : rows).map((r) => ({ ...r, appealAt: r.appealAt ?? undefined }));
  return {
    data: items,
    items,
    nextCursor: hasMore ? encodeCursor({ o: offset + limit }) : null,
    hasMore,
  };
}

export async function adminGetAppeals(cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const actions = await db.moderationAction.findMany({
    where: { appealStatus: 'OPEN' },
    orderBy: { appealAt: 'desc' },
    skip: offset,
    take: limit + 1,
  });
  return paginate(actions, limit, offset);
}

export async function adminDecideAppeal(actionId: string, adminId: string, input: {
  decision: 'UPHELD' | 'OVERTURNED'; note?: string;
}) {
  // Atomic: only update if still OPEN
  const updated = await db.moderationAction.updateMany({
    where: { id: actionId, appealStatus: 'OPEN' },
    data: { appealStatus: input.decision, appealDecidedBy: adminId, appealNote: input.note },
  });
  if (updated.count === 0) {
    // Check if it exists at all
    const action = await db.moderationAction.findUnique({ where: { id: actionId } });
    if (!action) throw E.notFound();
    throw E.conflict('INVALID_STATE');
  }

  const action = await db.moderationAction.findUnique({ where: { id: actionId } });
  if (!action) throw E.notFound();

  if (input.decision === 'OVERTURNED') {
    if (action.targetType === 'LISTING') {
      // Restore only if the listing is still in the status this action produced —
      // never resurrect a sold/expired/deleted listing.
      const listing = await db.listing.findUnique({ where: { id: action.targetId }, select: { status: true, deletedAt: true } });
      if (listing && !listing.deletedAt && ['HIDDEN', 'AUTO_HIDDEN', 'SUSPENDED'].includes(listing.status)) {
        const restored = await db.listing.updateMany({
          where: { id: action.targetId, status: listing.status, deletedAt: null },
          data: { status: 'ACTIVE', statusReason: null },
        });
        if (restored.count > 0) {
          await db.moderationAction.create({
            data: { adminId, targetType: 'LISTING', targetId: action.targetId, action: 'RESTORE', reasonCode: 'OTHER', note: 'appeal overturned' },
          });
        }
      }
      await db.report.updateMany({ where: { targetType: 'LISTING', targetId: action.targetId, status: 'OPEN' }, data: { status: 'DISMISSED', resolvedBy: adminId, resolvedAt: new Date() } });
    } else if (action.targetType === 'USER') {
      const user = await db.user.findUnique({ where: { id: action.targetId }, select: { status: true } });
      if (user && user.status === 'SUSPENDED') {
        await db.user.updateMany({ where: { id: action.targetId }, data: { status: 'ACTIVE', statusReason: null, statusUntil: null } });
        await db.listing.updateMany({
          where: { ownerId: action.targetId, status: 'HIDDEN', statusReason: 'BAN', deletedAt: null },
          data: { status: 'ACTIVE', statusReason: null },
        });
        await db.moderationAction.create({
          data: { adminId, targetType: 'USER', targetId: action.targetId, action: 'RESTORE', reasonCode: 'OTHER', note: 'appeal overturned' },
        });
      }
    }
  }

  const ownerId = await _getTargetOwner(action.targetType, action.targetId);
  if (ownerId) {
    await notify(ownerId, 'appeal_decided', { decision: input.decision }, {
      dedupeKey: `ad:${actionId}`,
      data: { moderationActionId: actionId, decision: input.decision },
    });
  }

  await audit.log({
    actor: { type: 'ADMIN', id: adminId },
    action: `APPEAL_${input.decision}`,
    entity: 'ModerationAction',
    entityId: actionId,
    after: { decision: input.decision },
  });

  return { ok: true };
}

async function _getTargetOwner(targetType: string, targetId: string): Promise<string | null> {
  if (targetType === 'LISTING') {
    const l = await db.listing.findUnique({ where: { id: targetId }, select: { ownerId: true } });
    return l?.ownerId ?? null;
  }
  if (targetType === 'USER') return targetId;
  if (targetType === 'REVIEW') {
    const r = await db.review.findUnique({ where: { id: targetId }, select: { reviewerId: true } });
    return r?.reviewerId ?? null;
  }
  return null;
}

// ─── Blacklist ────────────────────────────────────────────────────────────────

export async function createBlacklist(adminId: string, input: { type: string; value: string; note?: string }) {
  // PHONE entries are stored digit-normalized so insert-time and check-time forms match
  const value = input.type === 'PHONE'
    ? input.value.replace(/\D/g, '').replace(/^0+/, '')
    : input.value.toLowerCase().trim();
  const entry = await db.blacklist.create({ data: { type: input.type, value, note: input.note, createdBy: adminId } });
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'BLACKLIST_ADD', entity: 'Blacklist', entityId: entry.id, after: { type: input.type, value } });
  return entry;
}

export async function listBlacklist(type?: string, cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const items = await db.blacklist.findMany({
    where: type ? { type } : {},
    orderBy: { createdAt: 'desc' },
    skip: offset,
    take: limit + 1,
  });
  return paginate(items, limit, offset);
}

export async function deleteBlacklist(id: string, adminId: string) {
  const entry = await db.blacklist.findUnique({ where: { id } });
  if (!entry) throw E.notFound();
  await db.blacklist.delete({ where: { id } });
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'BLACKLIST_REMOVE', entity: 'Blacklist', entityId: id, before: { type: entry.type, value: entry.value } });
  return { ok: true };
}

export async function checkBlacklist(type: string, value: string): Promise<boolean> {
  const normalized = type === 'PHONE'
    ? value.replace(/\D/g, '').replace(/^0+/, '')
    : value.toLowerCase().trim();
  if (type === 'PHONE') {
    const rows = await db.blacklist.findMany({ where: { type }, select: { value: true } });
    return rows.some((r) => r.value.replace(/\D/g, '').replace(/^0+/, '') === normalized);
  }
  const entry = await db.blacklist.findFirst({ where: { type, value: normalized } });
  return !!entry;
}
