import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { settings } from '../../shared/settings';
import { notify } from '../../shared/notify';
import { audit } from '../../shared/audit';
import { paginate, decodeCursor } from '../../shared/pagination';
import { computeUserFraud, computeListingFraud } from './fraud';

export const REASON_CODES = ['SCAM', 'PROHIBITED', 'DUPLICATE', 'WRONG_CATEGORY', 'MISLEADING', 'SPAM', 'OTHER'] as const;
export type ReasonCode = typeof REASON_CODES[number];

async function targetExists(targetType: string, targetId: string, reporterId: string): Promise<boolean> {
  if (targetType === 'LISTING') {
    const l = await db.listing.findUnique({ where: { id: targetId }, select: { status: true, deletedAt: true } });
    return !!l && !l.deletedAt;
  }
  if (targetType === 'USER') {
    const u = await db.user.findUnique({ where: { id: targetId }, select: { id: true } });
    return !!u;
  }
  if (targetType === 'REVIEW') {
    const r = await db.review.findUnique({ where: { id: targetId }, select: { status: true } });
    return !!r && r.status === 'VISIBLE';
  }
  if (targetType === 'THREAD') {
    const t = await db.chatThread.findUnique({ where: { id: targetId }, select: { buyerId: true, sellerId: true } });
    if (!t) return false;
    return t.buyerId === reporterId || t.sellerId === reporterId;
  }
  return false;
}

async function getTargetOwnerId(targetType: string, targetId: string): Promise<string | null> {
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

async function recomputePriority(targetType: string, targetId: string): Promise<void> {
  const cfg = await settings.get<{ reports: number; windowHours: number }>('moderation.autoHide', { reports: 5, windowHours: 24 });
  const windowStart = new Date(Date.now() - cfg.windowHours * 3600000);
  const reportCount = await db.report.count({ where: { targetType, targetId, status: 'OPEN' } });

  let targetFraud = 0;
  if (targetType === 'LISTING') {
    const l = await db.listing.findUnique({ where: { id: targetId }, select: { riskScore: true } });
    targetFraud = l?.riskScore ?? 0;
  } else if (targetType === 'USER') {
    const u = await db.user.findUnique({ where: { id: targetId }, select: { fraudScore: true } });
    targetFraud = u?.fraudScore ?? 0;
  }

  const priority = reportCount * 10 + targetFraud;
  await db.report.updateMany({ where: { targetType, targetId, status: 'OPEN' }, data: { priority } });
}

export async function evaluateAutoHide(listingId: string): Promise<void> {
  const cfg = await settings.get<{ reports: number; windowHours: number }>('moderation.autoHide', { reports: 5, windowHours: 24 });
  const windowStart = new Date(Date.now() - cfg.windowHours * 3600000);

  const distinctReporters = await db.report.groupBy({
    by: ['reporterId'],
    where: { targetType: 'LISTING', targetId: listingId, status: 'OPEN', createdAt: { gte: windowStart } },
  });

  if (distinctReporters.length < cfg.reports) return;

  const listing = await db.listing.findUnique({ where: { id: listingId }, select: { status: true, ownerId: true, title: true } });
  if (!listing || listing.status === 'AUTO_HIDDEN' || listing.status === 'HIDDEN') return;

  const updated = await db.listing.updateMany({
    where: { id: listingId, status: { notIn: ['AUTO_HIDDEN', 'HIDDEN'] } },
    data: { status: 'AUTO_HIDDEN', statusReason: 'REPORTS' },
  });
  if (updated.count === 0) return;

  await db.moderationAction.create({
    data: { adminId: null, targetType: 'LISTING', targetId: listingId, action: 'AUTO_HIDE', reasonCode: 'OTHER' },
  });

  await audit.log({
    actor: { type: 'SYSTEM', id: 'SYSTEM' },
    action: 'LISTING_AUTO_HIDDEN',
    entity: 'Listing',
    entityId: listingId,
    after: { status: 'AUTO_HIDDEN', reason: 'REPORTS' },
  });

  const { env } = await import('../../config/env');
  const appealRoute = `${env.PUBLIC_WEB_URL}/appeals`;
  await notify(listing.ownerId, 'listing_status', { title: listing.title, reason: 'AUTO_HIDDEN' }, {
    dedupeKey: `ls:${listingId}:AUTO_HIDDEN`,
    data: { listingId, status: 'AUTO_HIDDEN', appealRoute },
  });

  const { onListingStatusChanged } = await import('../listings/hooks');
  await onListingStatusChanged(listingId, listing.status, 'AUTO_HIDDEN').catch(() => {});
}

export async function createReport(reporterId: string, input: {
  targetType: string;
  targetId: string;
  reason: string;
  note?: string;
}) {
  const ownerId = await getTargetOwnerId(input.targetType, input.targetId);
  if (ownerId === reporterId) throw E.rule('CANNOT_REPORT_SELF');

  const exists = await targetExists(input.targetType, input.targetId, reporterId);
  if (!exists) throw E.notFound();

  const existing = await db.report.findFirst({
    where: { reporterId, targetType: input.targetType, targetId: input.targetId, status: 'OPEN' },
  });
  if (existing) throw E.conflict('ALREADY_REPORTED');

  const report = await db.report.create({
    data: { reporterId, targetType: input.targetType, targetId: input.targetId, reason: input.reason, note: input.note, status: 'OPEN', priority: 0 },
  });

  await recomputePriority(input.targetType, input.targetId);

  await notify(reporterId, 'report_received', {}, {
    dedupeKey: `rr:${report.id}`,
    data: { reportId: report.id },
  });

  if (input.targetType === 'LISTING') {
    await evaluateAutoHide(input.targetId);
    const newFraud = await computeListingFraud(input.targetId);
    await db.listing.update({ where: { id: input.targetId }, data: { riskScore: newFraud } });
  } else if (input.targetType === 'USER') {
    const newFraud = await computeUserFraud(input.targetId);
    await db.user.update({ where: { id: input.targetId }, data: { fraudScore: newFraud } });
  }

  return report;
}

export async function getMyReports(userId: string, cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const reports = await db.report.findMany({
    where: { reporterId: userId },
    orderBy: { createdAt: 'desc' },
    skip: offset,
    take: limit + 1,
    select: { id: true, targetType: true, targetId: true, status: true, createdAt: true },
  });
  return paginate(reports, limit, offset);
}

export async function adminGetReports(status = 'OPEN', cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const reports = await db.report.findMany({
    where: { status },
    orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }],
    skip: offset,
    take: limit + 1,
  });
  return paginate(reports, limit, offset);
}

export async function adminResolveReport(reportId: string, adminId: string, input: {
  decision: 'ACTION' | 'DISMISS';
  reasonCode?: string;
  note?: string;
}) {
  if (input.decision === 'ACTION' && !input.reasonCode) throw E.badRequest('VALIDATION_ERROR');
  if (input.reasonCode && !REASON_CODES.includes(input.reasonCode as ReasonCode)) throw E.badRequest('VALIDATION_ERROR');

  const report = await db.report.findUnique({ where: { id: reportId } });
  if (!report || report.status !== 'OPEN') throw E.notFound();

  const action = input.decision === 'ACTION' ? 'ACTIONED' : 'DISMISSED';
  const modAction = input.decision === 'ACTION' ? 'DISMISS' : 'DISMISS';

  await db.report.updateMany({
    where: { targetType: report.targetType, targetId: report.targetId, status: 'OPEN' },
    data: { status: action, resolvedBy: adminId, resolvedAt: new Date() },
  });

  await db.moderationAction.create({
    data: { adminId, targetType: report.targetType, targetId: report.targetId, action: modAction, reasonCode: input.reasonCode ?? 'OTHER', note: input.note },
  });

  await audit.log({
    actor: { type: 'ADMIN', id: adminId },
    action: `REPORT_${action}`,
    entity: 'Report',
    entityId: reportId,
    after: { decision: input.decision, reasonCode: input.reasonCode },
  });

  return { ok: true };
}
