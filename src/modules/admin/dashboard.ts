import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { audit } from '../../shared/audit';
import { notify } from '../../shared/notify';
import { settings } from '../../shared/settings';
import { paginate, decodeCursor } from '../../shared/pagination';

// ─── KPI cache (15s) ──────────────────────────────────────────────────────────
let kpiCache: { data: unknown; expiresAt: number } | null = null;

export async function getDashboardKpis() {
  if (kpiCache && kpiCache.expiresAt > Date.now()) return kpiCache.data;
  const now = new Date();
  const h24 = new Date(now.getTime() - 86400000);
  const d7 = new Date(now.getTime() - 7 * 86400000);
  const [newUsers24h, newUsers7d, newListings24h, activeChats, openReports, pendingVerifications, pendingPayments, pendingReview] = await Promise.all([
    db.user.count({ where: { createdAt: { gte: h24 } } }),
    db.user.count({ where: { createdAt: { gte: d7 } } }),
    db.listing.count({ where: { createdAt: { gte: h24 }, deletedAt: null } }),
    db.chatThread.count({ where: { lastMessageAt: { gte: h24 } } }),
    db.report.count({ where: { status: 'OPEN' } }),
    db.verificationRequest.count({ where: { status: 'PENDING' } }),
    db.payment.count({ where: { state: 'PENDING' } }),
    db.listing.count({ where: { status: 'PENDING_REVIEW', deletedAt: null } }),
  ]);
  const data = { newUsers24h, newUsers7d, newListings24h, activeChats, openReports, pendingVerifications, pendingPayments, pendingReview };
  kpiCache = { data, expiresAt: Date.now() + 15000 };
  return data;
}

// ─── System health ────────────────────────────────────────────────────────────
export const lastRunMap = new Map<string, Date>();
export const recentErrors: number[] = [];

export function recordError(): void {
  recentErrors.push(Date.now());
  if (recentErrors.length > 100) recentErrors.shift();
}

export async function getSystemHealth() {
  const t0 = Date.now();
  await db.$queryRaw`SELECT 1`;
  const dbPingMs = Date.now() - t0;
  const staleHours = await settings.get<number>('fx.staleHours', 72);
  const staleSuppressDays = await settings.get<number>('fx.staleSuppressDays', 7);
  const latestFx = await db.exchangeRate.findFirst({ where: { base: 'USD', quote: 'SDG' }, orderBy: { effectiveFrom: 'desc' } });
  const fxAgeHours = latestFx ? (Date.now() - latestFx.effectiveFrom.getTime()) / 3600000 : Infinity;
  const mem = process.memoryUsage();
  return {
    dbPingMs,
    uptimeSec: Math.floor(process.uptime()),
    memoryMb: Math.round(mem.rss / 1024 / 1024),
    recent5xxLastHour: recentErrors.filter((t) => t > Date.now() - 3600000).length,
    cronLastRun: Object.fromEntries([...lastRunMap.entries()].map(([k, v]) => [k, v.toISOString()])),
    fx: { stale: fxAgeHours > staleHours, suppressed: fxAgeHours > staleSuppressDays * 24, lastUpdated: latestFx?.effectiveFrom ?? null },
  };
}

// ─── Broadcasts ───────────────────────────────────────────────────────────────
export async function createBroadcast(adminId: string, input: {
  titleAr: string; titleEn: string; bodyAr: string; bodyEn: string;
  audience: Record<string, unknown>; scheduledAt?: string;
}) {
  const scheduledAt = input.scheduledAt ? new Date(input.scheduledAt) : null;
  if (scheduledAt && scheduledAt <= new Date()) throw E.badRequest('VALIDATION_ERROR');
  // Unscheduled broadcasts also go through the claim path — same SCHEDULED→SENDING→SENT flow
  const broadcast = await db.broadcast.create({
    data: { titleAr: input.titleAr, titleEn: input.titleEn, bodyAr: input.bodyAr, bodyEn: input.bodyEn, audience: input.audience as never, scheduledAt, status: 'SCHEDULED', createdBy: adminId },
  });
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'BROADCAST_CREATED', entity: 'Broadcast', entityId: broadcast.id, after: { scheduledAt, audience: input.audience } });
  if (!scheduledAt) {
    await _claimAndSend(broadcast.id).catch((e) => console.error('[broadcast] immediate send error:', e));
  }
  return broadcast;
}

export async function cancelBroadcast(id: string, adminId: string) {
  const updated = await db.broadcast.updateMany({ where: { id, status: 'SCHEDULED' }, data: { status: 'CANCELLED' } });
  if (updated.count === 0) throw E.conflict('INVALID_STATE');
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'BROADCAST_CANCELLED', entity: 'Broadcast', entityId: id });
  return { ok: true };
}

export async function listBroadcasts(cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const items = await db.broadcast.findMany({ orderBy: { createdAt: 'desc' }, skip: offset, take: limit + 1 });
  return paginate(items, limit, offset);
}

export async function publishScheduledBroadcasts(): Promise<void> {
  const now = new Date();

  // Recover broadcasts stuck in SENDING for more than 15 minutes (crashed sends)
  const stuckCutoff = new Date(now.getTime() - 15 * 60 * 1000);
  await db.broadcast.updateMany({
    where: { status: 'SENDING', sentAt: null, createdAt: { lt: stuckCutoff } },
    data: { status: 'SCHEDULED' },
  }).catch(() => {});

  const due = await db.broadcast.findMany({ where: { status: 'SCHEDULED', scheduledAt: { lte: now } }, take: 10 });
  for (const b of due) {
    await _claimAndSend(b.id).catch((e) => console.error('[broadcast] send error:', e));
  }
  lastRunMap.set('publishScheduledBroadcasts', new Date());
}

/** Atomically claim a SCHEDULED broadcast and send it — parallel callers send at most once. */
async function _claimAndSend(broadcastId: string): Promise<boolean> {
  const claimed = await db.broadcast.updateMany({ where: { id: broadcastId, status: 'SCHEDULED' }, data: { status: 'SENDING' } });
  if (claimed.count === 0) return false;
  await _sendBroadcast(broadcastId);
  return true;
}

async function _sendBroadcast(broadcastId: string): Promise<void> {
  const broadcast = await db.broadcast.findUnique({ where: { id: broadcastId } });
  if (!broadcast) return;
  const batchSize = await settings.get<number>('broadcasts.batchSize', 200);
  const audience = broadcast.audience as Record<string, unknown>;
  const where: Record<string, unknown> = { deletedAt: null, status: 'ACTIVE' };
  if (audience.capability) where.capabilities = { has: audience.capability };
  if (audience.language) where.language = (audience.language as string).toUpperCase();
  // audience.cityId is not supported: User stores a free-text city, not a Place id (see DEVIATIONS.md)
  let skip = 0; let sent = 0; let targeted = 0;
  for (;;) {
    const users = await db.user.findMany({ where: where as never, select: { id: true }, skip, take: batchSize });
    if (users.length === 0) break;
    targeted += users.length;
    for (const u of users) {
      await notify(u.id, 'broadcast', {}, { dedupeKey: `bc:${broadcastId}:${u.id}`, data: { broadcastId, titleAr: broadcast.titleAr, titleEn: broadcast.titleEn } });
      sent++;
    }
    if (users.length < batchSize) break;
    skip += batchSize;
  }
  await db.broadcast.update({ where: { id: broadcastId }, data: { status: 'SENT', sentAt: new Date(), stats: { targeted, sent } as never } });
}

// ─── Support tickets ──────────────────────────────────────────────────────────
export async function createTicket(input: { userId?: string; email?: string; subject: string; category?: string; message: string }) {
  if (!input.userId && !input.email) throw E.badRequest('VALIDATION_ERROR');
  const messages = [{ from: 'USER', body: input.message.slice(0, 2000), at: new Date().toISOString() }];
  return db.supportTicket.create({ data: { userId: input.userId, email: input.email, subject: input.subject.slice(0, 120), category: input.category, messages: messages as never } });
}

// ─── Ticket DTO mapping ──────────────────────────────────────────────────────
// Users never see adminId/assignedTo; staff messages are shown as "Support".
type TicketRow = { id: string; userId: string | null; email: string | null; subject: string; category: string | null; status: string; assignedTo: string | null; messages: unknown; createdAt: Date; updatedAt: Date };
type MsgRow = { from?: string; adminId?: string; body?: string; at?: string };

function ticketDto(t: TicketRow) {
  return {
    id: t.id,
    subject: t.subject,
    category: t.category,
    status: t.status,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    messages: (Array.isArray(t.messages) ? (t.messages as MsgRow[]) : []).map((m) => ({
      from: m.from === 'ADMIN' ? 'Support' : 'USER',
      body: m.body ?? '',
      at: m.at ?? null,
    })),
  };
}

/** Atomically append a message under a row lock so parallel appends are never lost. */
async function appendTicketMessage(ticketId: string, message: { from: 'USER' | 'ADMIN'; body: string; adminId?: string }) {
  await db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ messages: unknown }>>`
      SELECT "messages" FROM "SupportTicket" WHERE "id" = ${ticketId} FOR UPDATE
    `;
    if (!rows.length) throw E.notFound();
    const existing = Array.isArray(rows[0].messages) ? (rows[0].messages as MsgRow[]) : [];
    const next = [...existing, { from: message.from, ...(message.adminId ? { adminId: message.adminId } : {}), body: message.body, at: new Date().toISOString() }];
    await tx.supportTicket.update({ where: { id: ticketId }, data: { messages: next as never, updatedAt: new Date() } });
  });
}

export async function getMyTickets(userId: string, cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const items = await db.supportTicket.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, skip: offset, take: limit + 1 });
  return paginate(items.map(ticketDto), limit, offset);
}

export async function addTicketMessage(ticketId: string, userId: string, message: string) {
  const ticket = await db.supportTicket.findUnique({ where: { id: ticketId } });
  if (!ticket || ticket.userId !== userId) throw E.notFound();
  // A closed ticket cannot accept user replies
  if (ticket.status === 'CLOSED') throw E.rule('INVALID_STATE');
  await appendTicketMessage(ticketId, { from: 'USER', body: message.slice(0, 2000) });
  return db.supportTicket.findUnique({ where: { id: ticketId } }).then((t) => (t ? ticketDto(t) : null));
}

export async function adminGetTickets(cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const items = await db.supportTicket.findMany({ orderBy: { createdAt: 'desc' }, skip: offset, take: limit + 1 });
  return paginate(items, limit, offset);
}

export async function adminReplyTicket(ticketId: string, adminId: string, message: string) {
  const ticket = await db.supportTicket.findUnique({ where: { id: ticketId } });
  if (!ticket) throw E.notFound();
  await appendTicketMessage(ticketId, { from: 'ADMIN', adminId, body: message.slice(0, 2000) });
  const updated = await db.supportTicket.findUnique({ where: { id: ticketId } });
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'TICKET_REPLIED', entity: 'SupportTicket', entityId: ticketId, after: { length: Array.isArray(updated?.messages) ? (updated!.messages as MsgRow[]).length : 0 } });
  if (ticket.userId) {
    await notify(ticket.userId, 'support_reply', {}, { data: { ticketId, message } });
  }
  if (ticket.email && !ticket.userId) {
    const { sendEmail } = await import('../../shared/email');
    await sendEmail(ticket.email, 'Support reply', message).catch(() => {});
  }
  return updated;
}

export async function adminPatchTicket(ticketId: string, adminId: string, input: { status?: string; assignedTo?: string }) {
  const ticket = await db.supportTicket.findUnique({ where: { id: ticketId } });
  if (!ticket) throw E.notFound();
  const updated = await db.supportTicket.update({ where: { id: ticketId }, data: { ...input, updatedAt: new Date() } as never });
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'TICKET_UPDATED', entity: 'SupportTicket', entityId: ticketId, after: input });
  return updated;
}

// ─── CV portal ────────────────────────────────────────────────────────────────
export async function adminGetCvRequests(status?: string, cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const where = status ? { status } : {};
  const items = await db.cvBuildRequest.findMany({ where, orderBy: { createdAt: 'desc' }, skip: offset, take: limit + 1 });
  return paginate(items, limit, offset);
}

export async function adminAssignCvRequest(id: string, adminId: string, assignTo?: string) {
  const req = await db.cvBuildRequest.findUnique({ where: { id } });
  if (!req) throw E.notFound();
  if (!['PENDING', 'REVISION_REQUESTED'].includes(req.status)) throw E.conflict('INVALID_STATE');
  const updated = await db.cvBuildRequest.update({ where: { id }, data: { status: 'IN_PROGRESS', assignedTo: assignTo ?? adminId } });
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'CV_ASSIGNED', entity: 'CvBuildRequest', entityId: id });
  return updated;
}

export async function adminDeliverCv(id: string, adminId: string, mediaId: string) {
  const req = await db.cvBuildRequest.findUnique({ where: { id } });
  if (!req) throw E.notFound();
  if (req.status !== 'IN_PROGRESS') throw E.conflict('INVALID_STATE');
  // The delivered media must exist and be a private document
  const media = await db.mediaAsset.findUnique({ where: { id: mediaId } });
  if (!media || !media.isPrivate || media.kind !== 'DOC') throw E.badRequest('MEDIA_NOT_FOUND');
  // Atomic transition — a parallel deliver leaves the request untouched
  const updated = await db.cvBuildRequest.updateMany({
    where: { id, status: 'IN_PROGRESS' },
    data: { status: 'DELIVERED', deliveredMediaId: mediaId, deliveredAt: new Date() },
  });
  if (updated.count === 0) throw E.conflict('INVALID_STATE');
  // Mark media as attached so it is never cleaned up as an orphan
  await db.mediaAsset.update({ where: { id: mediaId }, data: { attachedAt: new Date() } });
  await notify(req.userId, 'cv_delivered', {}, { dedupeKey: `cvd:${id}`, data: { cvRequestId: id } });
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'CV_DELIVERED', entity: 'CvBuildRequest', entityId: id });
  return db.cvBuildRequest.findUnique({ where: { id } });
}

export async function adminPatchCvStatus(id: string, adminId: string, status: string) {
  const TRANSITIONS: Record<string, string[]> = {
    PENDING: ['IN_PROGRESS', 'CANCELLED'],
    IN_PROGRESS: ['DELIVERED', 'REVISION_REQUESTED', 'CANCELLED'],
    DELIVERED: ['APPROVED', 'REVISION_REQUESTED'],
    REVISION_REQUESTED: ['IN_PROGRESS', 'CANCELLED'],
    APPROVED: [], CANCELLED: [],
  };
  const req = await db.cvBuildRequest.findUnique({ where: { id } });
  if (!req) throw E.notFound();
  if (!TRANSITIONS[req.status]?.includes(status)) throw E.rule('INVALID_TRANSITION');
  const updated = await db.cvBuildRequest.update({ where: { id }, data: { status } });
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'CV_STATUS_UPDATED', entity: 'CvBuildRequest', entityId: id, after: { status } });
  return updated;
}

export async function getCvFile(id: string, userId: string) {
  const req = await db.cvBuildRequest.findUnique({ where: { id } });
  if (!req || req.userId !== userId) throw E.notFound();
  if (!['DELIVERED', 'APPROVED'].includes(req.status) || !req.deliveredMediaId) throw E.notFound();
  const { storage } = await import('../../shared/storage');
  return { url: storage.signedUrl(req.deliveredMediaId), expiresInSec: 300 };
}

// ─── Analytics ────────────────────────────────────────────────────────────────
export async function getAnalyticsOverview(from: Date, to: Date) {
  const [newUsers, dau, wau, mau] = await Promise.all([
    db.user.count({ where: { createdAt: { gte: from, lte: to } } }),
    db.session.groupBy({ by: ['userId'], where: { lastActiveAt: { gte: new Date(Date.now() - 86400000) } } }).then((r) => r.length),
    db.session.groupBy({ by: ['userId'], where: { lastActiveAt: { gte: new Date(Date.now() - 7 * 86400000) } } }).then((r) => r.length),
    db.session.groupBy({ by: ['userId'], where: { lastActiveAt: { gte: new Date(Date.now() - 30 * 86400000) } } }).then((r) => r.length),
  ]);
  return { newUsers, dau, wau, mau, from, to };
}

export async function getListingsByCategory(from: Date, to: Date) {
  return db.listing.groupBy({ by: ['categoryId'], where: { createdAt: { gte: from, lte: to }, deletedAt: null }, _count: { id: true }, orderBy: { _count: { id: 'desc' } }, take: 20 });
}

export async function getSearchTrends(from: Date, to: Date) {
  return db.searchLog.groupBy({ by: ['q'], where: { createdAt: { gte: from, lte: to }, q: { not: '' } }, _count: { id: true }, orderBy: { _count: { id: 'desc' } }, take: 20 });
}

export async function getZeroResults(from: Date, to: Date) {
  return db.searchLog.groupBy({ by: ['q'], where: { createdAt: { gte: from, lte: to }, resultCount: 0, q: { not: '' } }, _count: { id: true }, orderBy: { _count: { id: 'desc' } }, take: 20 });
}

export async function getPostFunnel(from: Date, to: Date) {
  const steps: Record<string, number> = {};
  for (let n = 1; n <= 5; n++) {
    steps[`step_${n}`] = await db.analyticsEvent.count({ where: { type: `post_step_${n}`, createdAt: { gte: from, lte: to } } });
  }
  const published = await db.analyticsEvent.count({ where: { type: 'post_published', createdAt: { gte: from, lte: to } } });
  return { steps, published };
}

export async function getSignupFunnel(from: Date, to: Date) {
  const windowDays = await settings.get<number>('analytics.otpFailWindowDays', 14);
  const alertPct = await settings.get<number>('analytics.otpFailAlertPct', 30);
  const windowStart = new Date(Date.now() - windowDays * 86400000);
  const [otpRequested, otpVerified] = await Promise.all([
    db.analyticsEvent.count({ where: { type: 'otp_requested', createdAt: { gte: from, lte: to } } }),
    db.analyticsEvent.count({ where: { type: 'otp_verified', createdAt: { gte: from, lte: to } } }),
  ]);
  const failRate = otpRequested > 0 ? (otpRequested - otpVerified) / otpRequested : 0;
  const od01Triggered = failRate > alertPct / 100;
  const verifyTimes = await db.analyticsEvent.findMany({ where: { type: 'otp_verified', createdAt: { gte: windowStart } }, select: { props: true }, take: 1000 });
  const times = verifyTimes.map((e) => (e.props as Record<string, unknown>).timeToVerifySec as number).filter(Boolean).sort((a, b) => a - b);
  const medianTimeToVerifySec = times.length > 0 ? times[Math.floor(times.length / 2)] : null;
  return { otpRequested, otpVerified, failRate, medianTimeToVerifySec, od01Triggered };
}

export async function getRetentionCohorts(from: Date, to: Date) {
  const cohortUsers = await db.user.findMany({ where: { createdAt: { gte: from, lte: to } }, select: { id: true, createdAt: true } });
  let d1 = 0, d7 = 0, d30 = 0;
  for (const u of cohortUsers) {
    const sessions = await db.session.findMany({ where: { userId: u.id }, select: { lastActiveAt: true } });
    const ts = sessions.map((s) => s.lastActiveAt.getTime());
    const base = u.createdAt.getTime();
    if (ts.some((t) => t >= base + 86400000 && t < base + 2 * 86400000)) d1++;
    if (ts.some((t) => t >= base + 7 * 86400000 && t < base + 8 * 86400000)) d7++;
    if (ts.some((t) => t >= base + 30 * 86400000 && t < base + 31 * 86400000)) d30++;
  }
  const total = cohortUsers.length || 1;
  return { cohortSize: cohortUsers.length, d1: Math.round(d1 / total * 100), d7: Math.round(d7 / total * 100), d30: Math.round(d30 / total * 100) };
}

// ─── Event ingestion ──────────────────────────────────────────────────────────
const ALLOWED_TYPES = new Set([
  'session_start', 'search', 'listing_view', 'favorite', 'lead_chat', 'lead_whatsapp', 'lead_call',
  'apply', 'rental_request', 'appointment_request', 'post_published', 'search_impression', 'signup_step',
  'otp_requested', 'otp_verified',
  ...Array.from({ length: 10 }, (_, i) => `post_step_${i + 1}`),
]);
const PII_SUBSTRINGS = ['email', 'phone', 'name', 'password', 'token', 'address'];

function stripPii(obj: unknown): unknown {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(stripPii);
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const lower = k.toLowerCase();
    if (!PII_SUBSTRINGS.some((p) => lower.includes(p))) result[k] = stripPii(v);
  }
  return result;
}

export async function ingestEvents(userId: string | undefined, consent: boolean, events: Array<{ type: string; listingId?: string; props?: Record<string, unknown> }>) {
  if (events.length > 50) throw E.badRequest('VALIDATION_ERROR');
  const { createHmac } = await import('crypto');
  const { env } = await import('../../config/env');
  // Client-posted events that must never inflate business analytics
  const CLIENT_BLOCKED_TYPES = new Set(['listing_view', 'lead_chat', 'lead_whatsapp', 'lead_call']);
  let dropped = 0;
  for (const ev of events) {
    if (!ALLOWED_TYPES.has(ev.type)) { dropped++; continue; }
    if (!consent && ev.type !== 'session_start') continue;
    // Block client-side inflation of business analytics
    if (CLIENT_BLOCKED_TYPES.has(ev.type)) { dropped++; continue; }
    const userHash = userId ? createHmac('sha256', env.ANALYTICS_SALT).update(userId).digest('hex') : undefined;
    const props = stripPii(ev.props ?? {}) as Record<string, unknown>;
    await db.analyticsEvent.create({ data: { type: ev.type, listingId: ev.listingId, props: props as never, userId: null, userHash } }).catch(() => {});
  }
  return { accepted: events.length - dropped, dropped };
}

// ─── FX staleness check ───────────────────────────────────────────────────────
export async function runFxStalenessCheck(): Promise<void> {
  const staleHours = await settings.get<number>('fx.staleHours', 72);
  const latestFx = await db.exchangeRate.findFirst({ where: { base: 'USD', quote: 'SDG' }, orderBy: { effectiveFrom: 'desc' } });
  const ageHours = latestFx ? (Date.now() - latestFx.effectiveFrom.getTime()) / 3600000 : Infinity;
  if (ageHours > staleHours) console.warn('[cron] FX rate is stale:', Math.round(ageHours), 'hours old');
  lastRunMap.set('runFxStalenessCheck', new Date());
}
