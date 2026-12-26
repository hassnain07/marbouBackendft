import bcrypt from 'bcryptjs';
import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { settings } from '../../shared/settings';
import { invalidateUserSessions } from '../../shared/auth';
import { storage } from '../../shared/storage';
import { lastRunMap } from '../admin/dashboard';
import type { Response } from 'express';

// ─── Re-authentication (password accounts, or a fresh email code for social-only) ──

async function reAuth(userId: string, input: { password?: string; code?: string }): Promise<void> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { email: true, passwordHash: true } });
  if (!user) throw E.unauthorized();

  if (user.passwordHash) {
    if (!input.password) throw E.forbidden();
    const valid = await bcrypt.compare(input.password, user.passwordHash);
    if (!valid) throw E.forbidden();
    return;
  }

  // Social-only account: verify a fresh DELETE_ACCOUNT email code
  if (!user.email || !input.code) throw E.forbidden();
  const { requestOtp, verifyOtp } = await import('../auth/service');
  await requestOtp({ email: user.email, purpose: 'DELETE_ACCOUNT', channel: 'EMAIL', userId, lang: 'ar' });
  await verifyOtp({ email: user.email, code: input.code, purpose: 'DELETE_ACCOUNT', lang: 'ar' });
}

// ─── Export ───────────────────────────────────────────────────────────────────

const exportRateMap = new Map<string, number>(); // userId -> last successful export timestamp

export async function exportUserData(userId: string, res: Response, input: { password?: string; code?: string }): Promise<void> {
  await reAuth(userId, input);

  const rateLimitHours = await settings.get<number>('exports.rateLimitHours', 1);
  const last = exportRateMap.get(userId);
  if (last && Date.now() - last < rateLimitHours * 3600000) throw E.tooMany('EXPORT_RATE_LIMIT');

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

  // Rate limit only counts successful generations
  exportRateMap.set(userId, Date.now());

  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="marbou-export-${userId}.json"`);
  res.send(JSON.stringify(payload, null, 2));
}

// ─── Deletion ─────────────────────────────────────────────────────────────────

export async function requestDeletion(userId: string, input: { password?: string; code?: string }): Promise<void> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { email: true, passwordHash: true } });
  if (!user?.email) throw E.badRequest('VALIDATION_ERROR');

  const passwordAccount = !!user.passwordHash;
  await reAuth(userId, input);

  // For password accounts send a fresh code now; code-auth already burned a fresh one
  if (passwordAccount) {
    const { requestOtp } = await import('../auth/service');
    await requestOtp({ email: user.email, purpose: 'DELETE_ACCOUNT', channel: 'EMAIL', userId, lang: 'ar' });
  }
}

async function _startDeletion(userId: string): Promise<void> {
  await db.user.update({ where: { id: userId }, data: { status: 'PENDING_DELETION', deletionRequestedAt: new Date() } });
  await db.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
  invalidateUserSessions(userId);
  // Mark hidden-by-deletion listings so cancel restores only these
  await db.listing.updateMany({
    where: { ownerId: userId, status: { in: ['ACTIVE', 'PENDING_REVIEW'] }, deletedAt: null },
    data: { status: 'HIDDEN', statusReason: 'DELETION' },
  });
}

export async function confirmDeletion(userId: string, code: string): Promise<void> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!user?.email) throw E.badRequest('VALIDATION_ERROR');
  const { verifyOtp } = await import('../auth/service');
  await verifyOtp({ email: user.email, code, purpose: 'DELETE_ACCOUNT', lang: 'ar' });
  await _startDeletion(userId);
}

export async function cancelDeletion(userId: string): Promise<void> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { status: true } });
  if (!user || user.status !== 'PENDING_DELETION') throw E.badRequest('VALIDATION_ERROR');
  await db.user.update({ where: { id: userId }, data: { status: 'ACTIVE', deletionRequestedAt: null } });
  // Restore ONLY the listings the deletion flow hid — moderator/ban-hidden ones keep their reason
  await db.listing.updateMany({
    where: { ownerId: userId, status: 'HIDDEN', statusReason: 'DELETION', deletedAt: null },
    data: { status: 'ACTIVE', statusReason: null },
  });
}

export async function deactivateAccount(userId: string): Promise<void> {
  await db.user.update({ where: { id: userId }, data: { status: 'DEACTIVATED', deactivatedAt: new Date() } });
  await db.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
  invalidateUserSessions(userId);
  await db.listing.updateMany({
    where: { ownerId: userId, status: { in: ['ACTIVE', 'PENDING_REVIEW'] }, deletedAt: null },
    data: { status: 'HIDDEN', statusReason: 'DEACTIVATED' },
  });
}

// ─── Public deletion (no enumeration) ────────────────────────────────────────

export async function publicRequestDeletion(email: string): Promise<void> {
  const user = await db.user.findUnique({ where: { email: email.toLowerCase() } });
  if (!user) return; // identical response either way
  const { requestOtp } = await import('../auth/service');
  await requestOtp({ email: email.toLowerCase(), purpose: 'DELETE_ACCOUNT', channel: 'EMAIL', userId: user.id, lang: 'ar' }).catch(() => {});
}

export async function publicConfirmDeletion(email: string, code: string): Promise<void> {
  const { verifyOtp } = await import('../auth/service');
  // Unknown email behaves exactly like a wrong code (400)
  await verifyOtp({ email: email.toLowerCase(), code, purpose: 'DELETE_ACCOUNT', lang: 'ar' });
  const user = await db.user.findUnique({ where: { email: email.toLowerCase() } });
  if (!user) return;
  await _startDeletion(user.id);
}

// ─── Cron: run account deletion ───────────────────────────────────────────────

export async function runAccountDeletion(): Promise<number> {
  const graceDays = await settings.get<number>('deletion.graceDays', 14);
  const cutoff = new Date(Date.now() - graceDays * 86400000);

  const users = await db.user.findMany({
    where: { status: 'PENDING_DELETION', deletionRequestedAt: { lt: cutoff }, deletedAt: null },
    select: { id: true },
    take: 50,
  });

  let deleted = 0;
  for (const u of users) {
    try {
      await db.$transaction(async (tx) => _deleteUser(tx, u.id));
      deleted++;
    } catch (e) {
      // Log and move on — never mark this user done on failure
      console.error('[cron] account deletion failed for', u.id, e);
    }
  }

  if (deleted > 0) console.log(`[cron] Deleted ${deleted} accounts`);
  lastRunMap.set('runAccountDeletion', new Date());
  return deleted;
}

type Tx = Parameters<Parameters<typeof db.$transaction>[0]>[0];

async function _deleteUser(tx: Tx, userId: string): Promise<void> {
  // Remove every media asset (avatars, covers, private docs) and its files first
  const assets = await tx.mediaAsset.findMany({ where: { ownerId: userId }, select: { key: true, isPrivate: true } });
  for (const m of assets) await storage.delete(m.key, m.isPrivate).catch(() => {});
  await tx.mediaAsset.deleteMany({ where: { ownerId: userId } });

  await tx.candidateProfile.deleteMany({ where: { userId } });
  await tx.savedSearch.deleteMany({ where: { userId } });
  await tx.favorite.deleteMany({ where: { userId } });
  await tx.notification.deleteMany({ where: { userId } });
  await tx.socialIdentity.deleteMany({ where: { userId } });
  await tx.session.deleteMany({ where: { userId } });

  // Soft-delete + archive listings; chat messages, reviews and bookings are kept
  // with the anonymized author (their FKs do not cascade on user delete).
  await tx.listing.updateMany({ where: { ownerId: userId, deletedAt: null }, data: { deletedAt: new Date(), status: 'ARCHIVED' } });

  await tx.user.update({
    where: { id: userId },
    data: {
      fullName: 'Deleted user',
      email: `deleted_${userId}@deleted.local`,
      phone: null,
      verifiedPhone: null,
      avatarUrl: null,
      coverUrl: null,
      bio: null,
      city: null,
      languages: [] as never,
      badges: [] as never,
      deviceTokens: [] as never,
      quickReplies: [] as never,
      notifPrefs: {} as never,
      contactPrefs: {} as never,
      employerProfile: null as never,
      serviceProfile: null as never,
      deletedAt: new Date(),
      status: 'PENDING_DELETION',
    },
  });
}

// ─── Cron: retention ─────────────────────────────────────────────────────────

export async function runRetention(): Promise<Record<string, number>> {
  const results: Record<string, number> = {};
  const monthsAgo = async (key: string, dflt: number) => {
    const v = await settings.get<number>(key, dflt);
    return new Date(Date.now() - v * 30 * 86400000);
  };

  // OTP used/expired past retention.otpHours
  const otpHours = await settings.get<number>('retention.otpHours', 24);
  const otpResult = await db.otpCode.deleteMany({ where: { OR: [{ usedAt: { not: null } }, { expiresAt: { lt: new Date() } }], sentAt: { lt: new Date(Date.now() - otpHours * 3600000) } } });
  results.otp = otpResult.count;

  const loginCutoff = await monthsAgo('retention.loginEventMonths', 12);
  results.loginEvents = (await db.loginEvent.deleteMany({ where: { createdAt: { lt: loginCutoff } } })).count;

  const sessionCutoff = await monthsAgo('retention.sessionMonths', 12);
  results.sessions = (await db.session.deleteMany({ where: { createdAt: { lt: sessionCutoff } } })).count;

  const analyticsCutoff = await monthsAgo('retention.analyticsMonths', 13);
  results.analyticsEvents = (await db.analyticsEvent.deleteMany({ where: { createdAt: { lt: analyticsCutoff } } })).count;

  const searchLogCutoff = await monthsAgo('retention.searchLogMonths', 13);
  results.searchLogs = (await db.searchLog.deleteMany({ where: { createdAt: { lt: searchLogCutoff } } })).count;

  // Read notifications past their window are purged; unread ones are kept regardless of age.
  const notifCutoff = await monthsAgo('retention.notificationMonths', 12);
  const notifOld = await db.notification.deleteMany({ where: { readAt: { not: null, lt: notifCutoff } } });
  // Owner publish acknowledgments are transient receipts — purge them on each pass.
  const notifAcks = await db.notification.deleteMany({ where: { type: 'listing_published' } });
  results.notifications = notifOld.count + notifAcks.count;

  // Verification documents past their post-decision window: delete file + asset row, clear keys
  const verifyDays = await settings.get<number>('retention.verificationDocDays', 90);
  const verifyDocCutoff = new Date(Date.now() - verifyDays * 86400000);
  const verifyReqs = await db.verificationRequest.findMany({
    where: { decidedAt: { lt: verifyDocCutoff }, documentKeys: { isEmpty: false } },
    select: { id: true, documentKeys: true },
    take: 100,
  });
  let verifyDocCount = 0;
  for (const req of verifyReqs) {
    for (const key of req.documentKeys) {
      await storage.delete(key, true).catch(() => {});
      await db.mediaAsset.deleteMany({ where: { id: key } }).catch(() => {});
      verifyDocCount++;
    }
    await db.verificationRequest.update({ where: { id: req.id }, data: { documentKeys: [] } });
  }
  results.verificationDocs = verifyDocCount;

  // Soft-deleted listings past their window: hard delete with dependents, hold when reported
  const listingDays = await settings.get<number>('retention.softDeletedListingDays', 90);
  const listingCutoff = new Date(Date.now() - listingDays * 86400000);
  const staleListings = await db.listing.findMany({
    where: { deletedAt: { lt: listingCutoff } },
    select: { id: true },
    take: 200,
  });
  let listingDeletes = 0;
  for (const l of staleListings) {
    const openReport = await db.report.findFirst({ where: { targetType: 'LISTING', targetId: l.id, status: 'OPEN' } });
    if (openReport) continue;
    const deleted = await db.$transaction(async (tx) => {
      // Detach restrict-FK dependents, cascading children (media/views/favorites) follow the delete
      await tx.chatThread.updateMany({ where: { listingId: l.id }, data: { listingId: null } });
      const n = await tx.listing.deleteMany({ where: { id: l.id, deletedAt: { lt: listingCutoff } } });
      return n.count;
    }).catch(() => 0);
    listingDeletes += deleted;
  }
  results.listings = listingDeletes;

  // Chat messages past their window (per thread), holding threads with an OPEN report
  const chatMonths = await settings.get<number>('retention.chatMessageMonths', 24);
  const msgCutoff = new Date(Date.now() - chatMonths * 30 * 86400000);
  const oldThreads = await db.chatThread.findMany({
    where: { lastMessageAt: { lt: msgCutoff } },
    select: { id: true },
    take: 100,
  });
  let msgCount = 0;
  for (const t of oldThreads) {
    const openReport = await db.report.findFirst({ where: { targetType: 'THREAD', targetId: t.id, status: 'OPEN' } });
    if (openReport) continue;
    const r = await db.chatMessage.deleteMany({ where: { threadId: t.id, sentAt: { lt: msgCutoff } } });
    msgCount += r.count;
  }
  results.chatMessages = msgCount;

  console.log('[cron] Retention run:', results);
  lastRunMap.set('runRetention', new Date());
  return results;
}
