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
    // Only ACTIVE listings are visible to non-owners (no existence probing)
    return !!l && !l.deletedAt && l.status === 'ACTIVE';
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
  // Priority = report volume + reporter reliability, deterministic across equal volumes.
  const openReports = await db.report.findMany({
    where: { targetType, targetId, status: 'OPEN' },
    select: { reporterId: true },
  });
  const reporters = [...new Set(openReports.map((r) => r.reporterId))];

  // reporterReliability = actioned/total reports of the reporter * 20, capped at 20 overall
  let reliability = 0;
  if (reporters.length > 0) {
    let sum = 0;
    for (const rid of reporters) {
      const [total, actioned] = await Promise.all([
        db.report.count({ where: { reporterId: rid } }),
        db.report.count({ where: { reporterId: rid, status: 'ACTIONED' } }),
      ]);
      sum += total > 0 ? actioned / total : 0;
    }
    reliability = Math.min(20, Math.round(20 * (sum / reporters.length)));
  }

  const priority = openReports.length * 10 + reliability;
  await db.report.updateMany({ where: { targetType, targetId, status: 'OPEN' }, data: { priority } });
}

/** Reads auto-hide config from both the object setting and flat override keys. */
async function autoHideCfg(): Promise<{ reports: number; windowHours: number }> {
  const obj = await settings.get<{ reports?: number; windowHours?: number }>('moderation.autoHide', { reports: 5, windowHours: 24 });
  const reports = await settings.get<number>('moderation.autoHide.reports', obj.reports ?? 5);
  const windowHours = await settings.get<number>('moderation.autoHide.windowHours', obj.windowHours ?? 24);
  return { reports, windowHours };
}

export async function evaluateAutoHide(listingId: string): Promise<void> {
  const cfg = await autoHideCfg();
  const windowStart = new Date(Date.now() - cfg.windowHours * 3600000);

  const distinctReporters = await db.report.groupBy({
    by: ['reporterId'],
    where: { targetType: 'LISTING', targetId: listingId, status: 'OPEN', createdAt: { gte: windowStart } },
  });

  if (distinctReporters.length < cfg.reports) return;

  const listing = await db.listing.findUnique({ where: { id: listingId }, select: { status: true, ownerId: true, title: true } });
  if (!listing) return;
  // Only ACTIVE listings auto-hide; SUSPENDED/SOLD/DRAFT/EXPIRED/ARCHIVED/PENDING_REVIEW are untouched
  if (listing.status !== 'ACTIVE') return;

  const actionRow = await db.moderationAction.create({
    data: { adminId: null, targetType: 'LISTING', targetId: listingId, action: 'AUTO_HIDE', reasonCode: 'OTHER' },
  });

  const updated = await db.listing.updateMany({
    where: { id: listingId, status: 'ACTIVE' },
    data: { status: 'AUTO_HIDDEN', statusReason: 'REPORTS' },
  });
  if (updated.count === 0) {
    await db.moderationAction.delete({ where: { id: actionRow.id } }).catch(() => {});
    return;
  }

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
    dedupeKey: `ls:${actionRow.id}`,
    data: { listingId, status: 'AUTO_HIDDEN', appealRoute, moderationActionId: actionRow.id },
  });

  const { onListingStatusChanged } = await import('../listings/hooks');
  await onListingStatusChanged(listingId, 'ACTIVE', 'AUTO_HIDDEN').catch(() => {});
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
    const listing = await db.listing.findUnique({ where: { id: input.targetId }, select: { riskScore: true } });
    const newFraud = await computeListingFraud(input.targetId);
    // Never lower the stored scan risk — keep the max of scan risk and recomputed fraud
    const next = Math.max(listing?.riskScore ?? 0, newFraud);
    await db.listing.update({ where: { id: input.targetId }, data: { riskScore: next } });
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

  // Attach a contact-free target summary per row
  const items = await Promise.all(reports.map(async (r) => {
    let target: Record<string, unknown> | null = null;
    if (r.targetType === 'LISTING') {
      const l = await db.listing.findUnique({ where: { id: r.targetId }, select: { title: true, publicSeq: true, ownerId: true } });
      if (l) target = { title: l.title, readableId: `MARBOU-${String(l.publicSeq).padStart(5, '0')}`, ownerId: l.ownerId };
    } else if (r.targetType === 'USER') {
      const u = await db.user.findUnique({ where: { id: r.targetId }, select: { fullName: true } });
      if (u) target = { fullName: u.fullName };
    }
    return { ...r, target };
  }));
  return paginate(items, limit, offset);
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

  await db.report.updateMany({
    where: { targetType: report.targetType, targetId: report.targetId, status: 'OPEN' },
    data: { status: action, resolvedBy: adminId, resolvedAt: new Date() },
  });

  // Apply a moderation action record for ACTION decisions.
  // The report resolution is BOOKKEEPING only — the actual status change on the target
  // is applied through the specific admin moderation endpoints (hide/suspend/etc.).
  // This avoids inadvertent status changes when a report is resolved that was already
  // handled by a prior explicit moderation action.
  if (input.decision === 'ACTION') {
    const reasonCode = input.reasonCode ?? 'OTHER';
    await db.moderationAction.create({
      data: {
        adminId,
        targetType: report.targetType,
        targetId: report.targetId,
        action: 'ACTIONED',
        reasonCode,
        note: input.note,
      },
    });
  } else {
    await db.moderationAction.create({
      data: { adminId, targetType: report.targetType, targetId: report.targetId, action: 'DISMISS', reasonCode: input.reasonCode ?? 'OTHER', note: input.note },
    });
  }

  await audit.log({
    actor: { type: 'ADMIN', id: adminId },
    action: `REPORT_${action}`,
    entity: 'Report',
    entityId: reportId,
    after: { decision: input.decision, reasonCode: input.reasonCode },
  });

  return { ok: true };
}
