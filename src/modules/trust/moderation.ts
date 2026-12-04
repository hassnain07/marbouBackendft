import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { audit } from '../../shared/audit';
import { notify } from '../../shared/notify';
import { paginate, decodeCursor } from '../../shared/pagination';
import { invalidateUserSessions } from '../../shared/auth';
import { REASON_CODES } from './reports';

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

export async function adminModerateListing(listingId: string, adminId: string, action: string, input: {
  reasonCode?: string; note?: string; title?: string; description?: string; price?: number;
}) {
  if (!input.reasonCode && action !== 'APPROVE' && action !== 'EDIT') throw E.badRequest('VALIDATION_ERROR');
  if (input.reasonCode && !REASON_CODES.includes(input.reasonCode as never)) throw E.badRequest('VALIDATION_ERROR');

  const listing = await db.listing.findUnique({ where: { id: listingId }, select: { status: true, ownerId: true, title: true, deletedAt: true } });
  if (!listing || listing.deletedAt) throw E.notFound();

  const reasonCode = input.reasonCode ?? 'OTHER';
  let newStatus = listing.status;

  if (action === 'HIDE') {
    newStatus = 'HIDDEN';
    await db.listing.updateMany({ where: { id: listingId, status: listing.status }, data: { status: 'HIDDEN', statusReason: reasonCode } });
  } else if (action === 'SUSPEND') {
    newStatus = 'SUSPENDED';
    await db.listing.updateMany({ where: { id: listingId, status: listing.status }, data: { status: 'SUSPENDED', statusReason: reasonCode } });
  } else if (action === 'DELETE') {
    await db.listing.updateMany({ where: { id: listingId }, data: { deletedAt: new Date(), statusReason: reasonCode } });
  } else if (action === 'RESTORE') {
    newStatus = 'ACTIVE';
    await db.listing.updateMany({ where: { id: listingId }, data: { status: 'ACTIVE', statusReason: null } });
  } else if (action === 'APPROVE') {
    if (listing.status !== 'PENDING_REVIEW') throw E.rule('INVALID_STATE');
    newStatus = 'ACTIVE';
    await db.listing.updateMany({ where: { id: listingId, status: 'PENDING_REVIEW' }, data: { status: 'ACTIVE', statusReason: null } });
  } else if (action === 'EDIT') {
    const data: Record<string, unknown> = {};
    if (input.title) data.title = input.title;
    if (input.description) data.description = input.description;
    if (input.price !== undefined) data.price = input.price;
    await db.listing.update({ where: { id: listingId }, data: data as never });
    setImmediate(() => { import('../listings/scan').then((m) => m.scanListing(listingId)).catch(() => {}); });
  }

  await db.moderationAction.create({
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

  if (action !== 'EDIT' && newStatus !== listing.status) {
    const { env } = await import('../../config/env');
    const appealRoute = `${env.PUBLIC_WEB_URL}/appeals`;
    await notify(listing.ownerId, 'listing_status', { title: listing.title, reason: reasonCode }, {
      dedupeKey: `ls:${listingId}:${action}`,
      data: { listingId, status: newStatus, reasonCode, appealRoute },
    });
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
  const fraudAlert = 70;
  const [listings, users, pending] = await Promise.all([
    db.listing.findMany({
      where: { riskScore: { gte: fraudAlert }, deletedAt: null, status: { notIn: ['HIDDEN', 'AUTO_HIDDEN', 'SUSPENDED'] } },
      select: { id: true, title: true, riskScore: true, status: true },
      take: 50,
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
  return { listings, users, pendingReview: pending };
}

// ─── User sanctions ───────────────────────────────────────────────────────────

export async function adminSuspendUser(targetId: string, adminId: string, input: {
  reasonCode: string; days?: number; ban?: boolean;
}) {
  if (!REASON_CODES.includes(input.reasonCode as never)) throw E.badRequest('VALIDATION_ERROR');
  if (targetId === adminId) throw E.rule('CANNOT_REPORT_SELF');

  const user = await db.user.findUnique({ where: { id: targetId }, select: { status: true, statusReason: true } });
  if (!user) throw E.notFound();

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
  await db.moderationAction.create({
    data: { adminId, targetType: 'USER', targetId, action, reasonCode: input.reasonCode },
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

  const wasBanned = user.statusReason === 'BANNED';
  await db.user.update({ where: { id: targetId }, data: { status: 'ACTIVE', statusReason: null, statusUntil: null } });

  if (wasBanned) {
    await db.listing.updateMany({
      where: { ownerId: targetId, status: 'HIDDEN', statusReason: 'BAN', deletedAt: null },
      data: { status: 'ACTIVE', statusReason: null },
    });
  }

  await db.moderationAction.create({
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

// ─── Appeals ──────────────────────────────────────────────────────────────────

export async function createAppeal(userId: string, input: { moderationActionId: string; message: string }) {
  const action = await db.moderationAction.findUnique({ where: { id: input.moderationActionId } });
  if (!action) throw E.notFound();
  if (action.appealStatus) throw E.conflict('ALREADY_APPEALED');

  // Verify ownership
  const ownerId = await _getTargetOwner(action.targetType, action.targetId);
  if (ownerId !== userId) throw E.forbidden();

  await db.moderationAction.update({
    where: { id: input.moderationActionId },
    data: { appealMessage: input.message.slice(0, 1000), appealStatus: 'OPEN', appealAt: new Date() },
  });

  return { ok: true };
}

export async function getMyAppeals(userId: string, cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const actions = await db.moderationAction.findMany({
    where: { appealStatus: { not: null } },
    orderBy: { appealAt: 'desc' },
    skip: offset,
    take: limit + 1,
  });
  // Filter to only the user's own targets
  const owned: typeof actions = [];
  for (const a of actions) {
    const ownerId = await _getTargetOwner(a.targetType, a.targetId);
    if (ownerId === userId) owned.push(a);
  }
  return paginate(owned, limit, offset);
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
  const action = await db.moderationAction.findUnique({ where: { id: actionId } });
  if (!action || action.appealStatus !== 'OPEN') throw E.notFound();

  await db.moderationAction.update({
    where: { id: actionId },
    data: { appealStatus: input.decision, appealDecidedBy: adminId, appealNote: input.note },
  });

  if (input.decision === 'OVERTURNED') {
    if (action.targetType === 'LISTING') {
      await db.listing.updateMany({ where: { id: action.targetId }, data: { status: 'ACTIVE', statusReason: null } });
      await db.report.updateMany({ where: { targetType: 'LISTING', targetId: action.targetId, status: 'OPEN' }, data: { status: 'DISMISSED', resolvedBy: adminId, resolvedAt: new Date() } });
    } else if (action.targetType === 'USER') {
      await db.user.updateMany({ where: { id: action.targetId }, data: { status: 'ACTIVE', statusReason: null, statusUntil: null } });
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
  const value = input.value.toLowerCase().trim();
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
  const normalized = value.toLowerCase().trim();
  const entry = await db.blacklist.findFirst({ where: { type, value: normalized } });
  return !!entry;
}
