import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { settings } from '../../shared/settings';
import { invalidateUserSessions } from '../../shared/auth';
import { storage } from '../../shared/storage';
import { lastRunMap } from '../admin/dashboard';
import type { Response } from 'express';

// ─── Export ───────────────────────────────────────────────────────────────────

const exportRateMap = new Map<string, number>(); // userId -> last export timestamp

export async function exportUserData(userId: string, res: Response): Promise<void> {
  const rateLimitHours = await settings.get<number>('exports.rateLimitHours', 1);
  const last = exportRateMap.get(userId);
  if (last && Date.now() - last < rateLimitHours * 3600000) throw E.tooMany('EXPORT_RATE_LIMIT');
  exportRateMap.set(userId, Date.now());

  const [user, listings, favorites, savedSearches, applications, bookings, messages, reviewsGiven, reviewsReceived, notifications] = await Promise.all([
    db.user.findUnique({ where: { id: userId }, select: { id: true, email: true, fullName: true, phone: true, language: true, status: true, createdAt: true, badges: true, capabilities: true } }),
    db.listing.findMany({ where: { ownerId: userId, deletedAt: null }, select: { id: true, title: true, status: true, createdAt: true } }),
    db.favorite.findMany({ where: { userId }, select: { listingId: true, createdAt: true } }),
    db.savedSearch.findMany({ where: { userId }, select: { id: true, name: true, query: true, createdAt: true } }),
    db.jobApplication.findMany({ where: { candidateId: userId }, select: { id: true, listingId: true, status: true, createdAt: true } }),
    db.booking.findMany({ where: { userId }, select: { id: true, kind: true, status: true, startsAt: true, endsAt: true } }),
    db.chatMessage.findMany({ where: { senderId: userId }, select: { id: true, threadId: true, type: true, body: true, sentAt: true } }),
    db.review.findMany({ where: { reviewerId: userId }, select: { id: true, context: true, rating: true, body: true, createdAt: true } }),
    db.review.findMany({ where: { subjectId: userId, status: 'VISIBLE' }, select: { id: true, context: true, rating: true, body: true, createdAt: true } }),
    db.notification.findMany({ where: { userId }, select: { id: true, type: true, createdAt: true, readAt: true } }),
  ]);

  const payload = { user, listings, favorites, savedSearches, applications, bookings, messages, reviewsGiven, reviewsReceived, notifications, exportedAt: new Date().toISOString() };

  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="marbou-export-${userId}.json"`);
  res.send(JSON.stringify(payload, null, 2));
}

// ─── Deletion ─────────────────────────────────────────────────────────────────

export async function requestDeletion(userId: string): Promise<void> {
  await db.user.update({ where: { id: userId }, data: { status: 'PENDING_DELETION', deletionRequestedAt: new Date() } });
  await db.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
  invalidateUserSessions(userId);
  await db.listing.updateMany({ where: { ownerId: userId, status: { in: ['ACTIVE', 'PENDING_REVIEW'] }, deletedAt: null }, data: { status: 'HIDDEN' } });
}

export async function cancelDeletion(userId: string): Promise<void> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { status: true } });
  if (!user || user.status !== 'PENDING_DELETION') throw E.badRequest('VALIDATION_ERROR');
  await db.user.update({ where: { id: userId }, data: { status: 'ACTIVE', deletionRequestedAt: null } });
  await db.listing.updateMany({ where: { ownerId: userId, status: 'HIDDEN', deletedAt: null }, data: { status: 'ACTIVE' } });
}

export async function deactivateAccount(userId: string): Promise<void> {
  await db.user.update({ where: { id: userId }, data: { status: 'DEACTIVATED', deactivatedAt: new Date() } });
  await db.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
  invalidateUserSessions(userId);
  await db.listing.updateMany({ where: { ownerId: userId, status: { in: ['ACTIVE', 'PENDING_REVIEW'] }, deletedAt: null }, data: { status: 'HIDDEN', statusReason: 'DEACTIVATED' } });
}

// Public account deletion (no enumeration)
export async function publicRequestDeletion(email: string): Promise<void> {
  const user = await db.user.findUnique({ where: { email: email.toLowerCase() } });
  if (!user) return; // always 200
  const { requestOtp } = await import('../auth/service');
  await requestOtp({ email: email.toLowerCase(), purpose: 'DELETE_ACCOUNT', channel: 'EMAIL', userId: user.id, lang: 'ar' }).catch(() => {});
}

export async function publicConfirmDeletion(email: string, code: string): Promise<void> {
  const { verifyOtp } = await import('../auth/service');
  await verifyOtp({ email: email.toLowerCase(), code, purpose: 'DELETE_ACCOUNT', lang: 'ar' });
  const user = await db.user.findUnique({ where: { email: email.toLowerCase() } });
  if (!user) return;
  await requestDeletion(user.id);
}

// ─── Cron: run account deletion ───────────────────────────────────────────────

export async function runAccountDeletion(): Promise<void> {
  const graceDays = await settings.get<number>('deletion.graceDays', 14);
  const cutoff = new Date(Date.now() - graceDays * 86400000);

  const users = await db.user.findMany({
    where: { status: 'PENDING_DELETION', deletionRequestedAt: { lt: cutoff }, deletedAt: null },
    select: { id: true },
    take: 50,
  });

  for (const u of users) {
    await _deleteUser(u.id);
  }

  if (users.length > 0) console.log(`[cron] Deleted ${users.length} accounts`);
  lastRunMap.set('runAccountDeletion', new Date());
}

async function _deleteUser(userId: string): Promise<void> {
  try {
    // Delete private media files
    const privateMedia = await db.mediaAsset.findMany({ where: { ownerId: userId, isPrivate: true } });
    for (const m of privateMedia) {
      await storage.delete(m.key, true).catch(() => {});
      await db.mediaAsset.delete({ where: { id: m.id } }).catch(() => {});
    }

    // Delete candidate profile, device tokens, saved searches, favorites, notifications, social identities
    await db.candidateProfile.deleteMany({ where: { userId } }).catch(() => {});
    await db.savedSearch.deleteMany({ where: { userId } }).catch(() => {});
    await db.favorite.deleteMany({ where: { userId } }).catch(() => {});
    await db.notification.deleteMany({ where: { userId } }).catch(() => {});
    await db.socialIdentity.deleteMany({ where: { userId } }).catch(() => {});
    await db.session.deleteMany({ where: { userId } }).catch(() => {});

    // Soft-delete + archive listings
    await db.listing.updateMany({ where: { ownerId: userId, deletedAt: null }, data: { deletedAt: new Date(), status: 'ARCHIVED' } });

    // Anonymize user
    const deletedEmail = `deleted_${userId}@deleted.local`;
    await db.user.update({
      where: { id: userId },
      data: {
        fullName: 'Deleted user',
        email: deletedEmail,
        phone: null,
        avatarUrl: null,
        bio: null,
        deletedAt: new Date(),
        status: 'PENDING_DELETION',
      },
    });

    invalidateUserSessions(userId);
  } catch (e) {
    console.error('[cron] deleteUser error for', userId, e);
  }
}

// ─── Cron: retention ─────────────────────────────────────────────────────────

export async function runRetention(): Promise<Record<string, number>> {
  const results: Record<string, number> = {};

  // OTP used/expired > 24h
  const otpCutoff = new Date(Date.now() - 24 * 3600000);
  const otpResult = await db.otpCode.deleteMany({ where: { OR: [{ usedAt: { not: null } }, { expiresAt: { lt: new Date() } }], sentAt: { lt: otpCutoff } } });
  results.otp = otpResult.count;

  // LoginEvent > 12 months
  const loginCutoff = new Date(Date.now() - 12 * 30 * 86400000);
  const loginResult = await db.loginEvent.deleteMany({ where: { createdAt: { lt: loginCutoff } } });
  results.loginEvents = loginResult.count;

  // Session > 12 months
  const sessionCutoff = new Date(Date.now() - 12 * 30 * 86400000);
  const sessionResult = await db.session.deleteMany({ where: { createdAt: { lt: sessionCutoff } } });
  results.sessions = sessionResult.count;

  // AnalyticsEvent > 13 months
  const analyticsCutoff = new Date(Date.now() - 13 * 30 * 86400000);
  const analyticsResult = await db.analyticsEvent.deleteMany({ where: { createdAt: { lt: analyticsCutoff } } });
  results.analyticsEvents = analyticsResult.count;

  // SearchLog > 13 months
  const searchLogResult = await db.searchLog.deleteMany({ where: { createdAt: { lt: analyticsCutoff } } });
  results.searchLogs = searchLogResult.count;

  // Read Notifications > 12 months
  const notifCutoff = new Date(Date.now() - 12 * 30 * 86400000);
  const notifResult = await db.notification.deleteMany({ where: { readAt: { not: null, lt: notifCutoff } } });
  results.notifications = notifResult.count;

  // Verification documents 90 days after decision
  const verifyDocCutoff = new Date(Date.now() - 90 * 86400000);
  const verifyReqs = await db.verificationRequest.findMany({
    where: { decidedAt: { lt: verifyDocCutoff }, documentKeys: { isEmpty: false } },
    select: { id: true, documentKeys: true },
    take: 100,
  });
  let verifyDocCount = 0;
  for (const req of verifyReqs) {
    for (const key of req.documentKeys) {
      await storage.delete(key, true).catch(() => {});
      verifyDocCount++;
    }
    await db.verificationRequest.update({ where: { id: req.id }, data: { documentKeys: [] } });
  }
  results.verificationDocs = verifyDocCount;

  // Soft-deleted listings > 90 days (hard delete cascade)
  const listingCutoff = new Date(Date.now() - 90 * 86400000);
  const deletedListings = await db.listing.findMany({
    where: { deletedAt: { lt: listingCutoff } },
    select: { id: true },
    take: 200,
  });
  // Check no open reports hold them
  let listingCount = 0;
  for (const l of deletedListings) {
    const openReport = await db.report.findFirst({ where: { targetType: 'LISTING', targetId: l.id, status: 'OPEN' } });
    if (openReport) continue;
    await db.listing.delete({ where: { id: l.id } }).catch(() => {});
    listingCount++;
  }
  results.listings = listingCount;

  // ChatMessage > 24 months after thread's last message (hold if open report)
  const msgCutoff = new Date(Date.now() - 24 * 30 * 86400000);
  const oldThreads = await db.chatThread.findMany({
    where: { lastMessageAt: { lt: msgCutoff } },
    select: { id: true },
    take: 100,
  });
  let msgCount = 0;
  for (const t of oldThreads) {
    const openReport = await db.report.findFirst({ where: { targetType: 'THREAD', targetId: t.id, status: 'OPEN' } });
    if (openReport) continue;
    const r = await db.chatMessage.deleteMany({ where: { threadId: t.id } });
    msgCount += r.count;
  }
  results.chatMessages = msgCount;

  console.log('[cron] Retention run:', results);
  lastRunMap.set('runRetention', new Date());
  return results;
}
