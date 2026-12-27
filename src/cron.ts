import cron from 'node-cron';
import { db } from './shared/db';
import { notify } from './shared/notify';
import { settings } from './shared/settings';
import { runCron } from './config/env';

export { liftExpiredSuspensions } from './modules/trust/moderation';
export { publishScheduledBroadcasts, runFxStalenessCheck } from './modules/admin/dashboard';
export { runAccountDeletion, runRetention } from './modules/account/service';

async function purgeExpiredOtps(): Promise<void> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const result = await db.otpCode.deleteMany({
    where: { OR: [{ usedAt: { not: null } }, { expiresAt: { lt: new Date() } }], sentAt: { lt: cutoff } },
  });
  if (result.count > 0) console.log(`[cron] Purged ${result.count} expired OTPs`);
}

async function expireListingsJob(): Promise<void> {
  const { expireListings } = await import('./modules/listings/write');
  const count = await expireListings();
  if (count > 0) console.log(`[cron] Expired ${count} listings`);
}

async function cleanOrphanMediaJob(): Promise<void> {
  const { cleanOrphanMedia } = await import('./modules/media/service');
  const count = await cleanOrphanMedia();
  if (count > 0) console.log(`[cron] Cleaned ${count} orphan media assets`);
}

async function sweepPendingReview(): Promise<void> {
  const { scanListing } = await import('./modules/listings/scan');
  const cutoff = new Date(Date.now() - 2 * 60 * 1000);
  const stuck = await db.listing.findMany({
    where: { status: 'PENDING_REVIEW', createdAt: { lt: cutoff } },
    select: { id: true },
    take: 50,
  });
  for (const l of stuck) {
    await scanListing(l.id).catch((e) => console.error('[cron] sweep scan error:', e));
  }
  if (stuck.length > 0) console.log(`[cron] Swept ${stuck.length} PENDING_REVIEW listings`);
}

export async function runExpiryReminders(): Promise<void> {
  const now = new Date();
  const in7d = new Date(now.getTime() + 7 * 86400000);
  const in1d = new Date(now.getTime() + 1 * 86400000);

  // 7-day reminders
  const expiring7 = await db.listing.findMany({
    where: { status: 'ACTIVE', deletedAt: null, reminded7: false, expiresAt: { lte: in7d, gt: in1d } },
    select: { id: true, ownerId: true, title: true, expiresAt: true },
    take: 200,
  });
  for (const l of expiring7) {
    const days = Math.ceil((l.expiresAt!.getTime() - now.getTime()) / 86400000);
    await notify(l.ownerId, 'listing_expiring', { title: l.title, days }, { dedupeKey: `le7:${l.id}`, data: { listingId: l.id } });
    await db.listing.update({ where: { id: l.id }, data: { reminded7: true } });
  }

  // 1-day reminders
  const expiring1 = await db.listing.findMany({
    where: { status: 'ACTIVE', deletedAt: null, reminded1: false, expiresAt: { lte: in1d, gt: now } },
    select: { id: true, ownerId: true, title: true, expiresAt: true },
    take: 200,
  });
  for (const l of expiring1) {
    const days = Math.ceil((l.expiresAt!.getTime() - now.getTime()) / 86400000);
    await notify(l.ownerId, 'listing_expiring', { title: l.title, days }, { dedupeKey: `le1:${l.id}`, data: { listingId: l.id } });
    await db.listing.update({ where: { id: l.id }, data: { reminded1: true } });
  }

  if (expiring7.length + expiring1.length > 0) {
    console.log(`[cron] Sent ${expiring7.length} 7-day and ${expiring1.length} 1-day expiry reminders`);
  }
}

export async function runAppointmentReminders(): Promise<void> {
  const now = new Date();
  const reminderHours = await settings.get<number[]>('appointments.reminderHours', [24, 2]);

  for (const hours of reminderHours) {
    const windowEnd = new Date(now.getTime() + hours * 3600000 + 5 * 60000);
    const flag = hours >= 12 ? 'h24' : 'h2';
    const notifType = hours >= 12 ? 'appointment_reminder_24h' : 'appointment_reminder_2h';

    const upcoming = await db.booking.findMany({
      where: {
        kind: 'APPOINTMENT',
        status: 'CONFIRMED',
        startsAt: { gte: now, lte: windowEnd },
      },
      select: { id: true, userId: true, providerId: true, startsAt: true, reminded: true },
      take: 200,
    });

    for (const b of upcoming) {
      const reminded = (b.reminded ?? {}) as Record<string, boolean>;
      if (reminded[flag]) continue;

      const dateStr = b.startsAt.toISOString();
      if (b.userId) {
        await notify(b.userId, notifType, { date: dateStr }, {
          dedupeKey: `${notifType}:${b.id}:${flag}`,
          data: { bookingId: b.id },
        });
      }
      await notify(b.providerId, notifType, { date: dateStr }, {
        dedupeKey: `${notifType}:${b.id}:${flag}:provider`,
        data: { bookingId: b.id },
      });

      await db.booking.update({
        where: { id: b.id },
        data: { reminded: { ...reminded, [flag]: true } as never },
      });
    }

    if (upcoming.length > 0) console.log(`[cron] Sent ${upcoming.length} ${notifType} reminders`);
  }
}

export async function runConfirmWindow(): Promise<void> {
  const confirmWindowHours = await settings.get<number>('appointments.confirmWindowHours', 72);
  const cutoff = new Date(Date.now() - confirmWindowHours * 3600000);

  const lapsed = await db.booking.findMany({
    where: {
      kind: 'APPOINTMENT',
      status: 'COMPLETED',
      completedAt: { lte: cutoff },
      disputedAt: null,
    },
    select: { id: true, userId: true, providerId: true, details: true, reminded: true },
    take: 200,
  });

  for (const b of lapsed) {
    const details = (b.details ?? {}) as Record<string, unknown>;
    if (details.reviewOpen) continue;

    if (b.userId) {
      await notify(b.userId, 'appointment_review_open', {}, {
        dedupeKey: `appointment_review_open:${b.id}`,
        data: { bookingId: b.id },
      });
    }

    await db.booking.update({
      where: { id: b.id },
      data: { details: { ...details, reviewOpen: true } as never },
    });
  }

  if (lapsed.length > 0) console.log(`[cron] Opened review window for ${lapsed.length} appointments`);
}

export async function runResponseRateJob(): Promise<void> {
  const since = new Date(Date.now() - 30 * 86400000);
  const olderThan24h = new Date(Date.now() - 86400000);
  const sellers = await db.chatThread.groupBy({
    by: ['sellerId'],
    where: { createdAt: { gte: since, lte: olderThan24h } },
    _count: { id: true },
  });

  for (const row of sellers) {
    const sellerId = row.sellerId;
    const threads = await db.chatThread.findMany({
      where: { sellerId, createdAt: { gte: since, lte: olderThan24h } },
      select: { id: true, createdAt: true },
    });

    let replied = 0;
    let totalDelayMs = 0;
    let repliedCount = 0;

    for (const t of threads) {
      const firstReply = await db.chatMessage.findFirst({
        where: { threadId: t.id, senderId: sellerId },
        orderBy: { sentAt: 'asc' },
      });
      if (firstReply) {
        const delayMs = firstReply.sentAt.getTime() - t.createdAt.getTime();
        if (delayMs <= 86400000) { replied++; totalDelayMs += delayMs; repliedCount++; }
      }
    }

    const responseRate = threads.length > 0 ? replied / threads.length : null;
    const avgResponseMin = repliedCount > 0 ? Math.round(totalDelayMs / repliedCount / 60000) : null;

    await db.user.update({
      where: { id: sellerId },
      data: { responseRate, avgResponseMin } as never,
    });
  }

  if (sellers.length > 0) console.log(`[cron] Updated response rates for ${sellers.length} sellers`);
}

async function runDailyDigest(): Promise<void> {
  // DAILY saved-search digest — only listings published since lastNotifiedAt
  const searches = await db.savedSearch.findMany({
    where: { frequency: 'DAILY' },
  });
  const { searchListings } = await import('./modules/search/service');
  for (const ss of searches) {
    try {
      const since = ss.lastNotifiedAt ?? new Date(0);
      const query = { ...(ss.query as Record<string, unknown>), publishedAfter: since };
      // Use raw DB count of new listings matching the query since lastNotifiedAt
      const newCount = await db.listing.count({
        where: {
          status: 'ACTIVE',
          deletedAt: null,
          publishedAt: { gt: since },
          ...((ss.query as Record<string, unknown>).categoryId
            ? { categoryId: (ss.query as Record<string, unknown>).categoryId as string }
            : {}),
        },
      });
      if (newCount > 0) {
        await notify(ss.userId, 'saved_search_match',
          { name: ss.name, title: `${newCount} new listing(s)` },
          { dedupeKey: `ssd:${ss.id}:${new Date().toISOString().slice(0, 10)}`, data: { savedSearchId: ss.id } },
        );
        await db.savedSearch.update({ where: { id: ss.id }, data: { lastNotifiedAt: new Date() } });
      }
    } catch { /* ignore per-search errors */ }
  }
}

// ─── Scheduled task registry (for graceful shutdown) ─────────────────────────
const tasks: { stop: () => void }[] = [];

function schedule(cronExpr: string, fn: () => void): void {
  tasks.push(cron.schedule(cronExpr, fn));
}

export function stopCron(): void {
  while (tasks.length) tasks.pop()?.stop();
  console.log('[cron] Scheduler stopped');
}

export function startCron(): void {
  if (!runCron) return;

  schedule('*/15 * * * *', () => {
    expireListingsJob().catch((e) => console.error('[cron] expire listings error:', e));
  });

  schedule('0 * * * *', () => {
    runExpiryReminders().catch((e) => console.error('[cron] expiry reminders error:', e));
  });

  schedule('0 3 * * *', () => {
    purgeExpiredOtps().catch((e) => console.error('[cron] OTP purge error:', e));
  });

  schedule('0 4 * * *', () => {
    cleanOrphanMediaJob().catch((e) => console.error('[cron] orphan media error:', e));
  });

  schedule('*/5 * * * *', () => {
    sweepPendingReview().catch((e) => console.error('[cron] sweep error:', e));
  });

  schedule('*/10 * * * *', () => {
    runAppointmentReminders().catch((e) => console.error('[cron] appointment reminders error:', e));
    runConfirmWindow().catch((e) => console.error('[cron] confirm window error:', e));
  });

  schedule('0 2 * * *', () => {
    runResponseRateJob().catch((e) => console.error('[cron] response rate error:', e));
  });

  schedule('0 6 * * *', () => {
    runDailyDigest().catch((e) => console.error('[cron] daily digest error:', e));
  });

  // Slice 5 cron jobs
  schedule('*/15 * * * *', () => {
    import('./modules/trust/moderation').then((m) => m.liftExpiredSuspensions()).catch((e) => console.error('[cron] lift suspensions error:', e));
  });

  schedule('*/15 * * * *', () => {
    import('./modules/admin/dashboard').then((m) => m.publishScheduledBroadcasts()).catch((e) => console.error('[cron] broadcasts error:', e));
  });

  schedule('0 1 * * *', () => {
    import('./modules/account/service').then((m) => m.runAccountDeletion()).catch((e) => console.error('[cron] account deletion error:', e));
  });

  schedule('0 2 * * *', () => {
    import('./modules/account/service').then((m) => m.runRetention()).catch((e) => console.error('[cron] retention error:', e));
  });

  schedule('0 3 * * *', () => {
    import('./modules/admin/dashboard').then((m) => m.runFxStalenessCheck()).catch((e) => console.error('[cron] fx staleness error:', e));
  });

  console.log('[cron] Scheduler started');
}
