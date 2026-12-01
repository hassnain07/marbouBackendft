import { createHash, randomBytes } from 'crypto';
import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { settings } from '../../shared/settings';
import { sendEmail, storeLastOtp } from '../../shared/email';
import { env } from '../../config/env';
import { businessRole, roleAtLeast } from './permissions';
import { paginate } from '../../shared/pagination';
import { searchListings } from '../search/service';

// ─── Slug generation ──────────────────────────────────────────────────────────

function slugify(name: string): string {
  const latin = name
    .toLowerCase()
    .replace(/[\u0600-\u06FF]+/g, '') // strip Arabic
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return latin || `biz-${randomBytes(4).toString('hex')}`;
}

async function uniqueSlug(base: string): Promise<string> {
  let slug = base.slice(0, 60);
  let i = 2;
  while (await db.businessProfile.findUnique({ where: { slug } })) {
    slug = `${base.slice(0, 57)}-${i++}`;
  }
  return slug;
}

// ─── Create business ──────────────────────────────────────────────────────────

export async function createBusiness(ownerId: string, input: {
  type: string; name: string; description?: string; hours?: Record<string, unknown>;
  lat?: number; lng?: number; cityId?: string; contacts?: Record<string, unknown>;
  logoMediaId?: string; coverMediaId?: string;
}) {
  const existing = await db.businessProfile.findUnique({ where: { ownerId } });
  if (existing) throw E.conflict('BUSINESS_EXISTS');

  let logoUrl: string | undefined;
  let coverUrl: string | undefined;
  if (input.logoMediaId) {
    const a = await db.mediaAsset.findUnique({ where: { id: input.logoMediaId } });
    if (!a || a.ownerId !== ownerId) throw E.badRequest('MEDIA_NOT_OWNED');
    logoUrl = a.url ?? undefined;
  }
  if (input.coverMediaId) {
    const a = await db.mediaAsset.findUnique({ where: { id: input.coverMediaId } });
    if (!a || a.ownerId !== ownerId) throw E.badRequest('MEDIA_NOT_OWNED');
    coverUrl = a.url ?? undefined;
  }

  const slug = await uniqueSlug(slugify(input.name));

  const biz = await db.businessProfile.create({
    data: {
      ownerId,
      type: input.type,
      name: input.name,
      slug,
      description: input.description,
      hours: (input.hours ?? {}) as never,
      lat: input.lat,
      lng: input.lng,
      cityId: input.cityId,
      contacts: (input.contacts ?? {}) as never,
      logoUrl,
      coverUrl,
    },
  });

  // Create OWNER staff row
  await db.businessStaff.create({
    data: { businessId: biz.id, userId: ownerId, email: (await db.user.findUnique({ where: { id: ownerId }, select: { email: true } }))?.email ?? '', role: 'OWNER', acceptedAt: new Date() },
  });

  // Grant DEALER capability
  const u = await db.user.findUnique({ where: { id: ownerId }, select: { capabilities: true } });
  if (!u!.capabilities.includes('DEALER' as never)) {
    await db.user.update({ where: { id: ownerId }, data: { capabilities: { push: 'DEALER' as never } } });
  }

  return biz;
}

// ─── Get business ─────────────────────────────────────────────────────────────

export async function getBusiness(idOrSlug: string) {
  const biz = await db.businessProfile.findFirst({
    where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
    include: { owner: { select: { id: true, ratingAvg: true, ratingCount: true } } },
  });
  if (!biz) throw E.notFound('NOT_FOUND');

  const activeListings = await db.listing.count({ where: { businessId: biz.id, status: 'ACTIVE', deletedAt: null } });

  return {
    id: biz.id, slug: biz.slug, type: biz.type, name: biz.name,
    description: biz.description, hours: biz.hours, lat: biz.lat, lng: biz.lng,
    cityId: biz.cityId, contacts: biz.contacts, logoUrl: biz.logoUrl, coverUrl: biz.coverUrl,
    verifiedAt: biz.verifiedAt, createdAt: biz.createdAt,
    activeListings,
    rating: { avg: biz.owner.ratingAvg, count: biz.owner.ratingCount },
  };
}

// ─── Patch business ───────────────────────────────────────────────────────────

export async function patchBusiness(businessId: string, actorId: string, input: Record<string, unknown>) {
  const role = await businessRole(actorId, businessId);
  if (!roleAtLeast(role, 'MANAGER')) throw E.notFound('NOT_FOUND');

  const data: Record<string, unknown> = {};
  if (input.name !== undefined) data.name = input.name;
  if (input.description !== undefined) data.description = input.description;
  if (input.hours !== undefined) data.hours = input.hours as never;
  if (input.lat !== undefined) data.lat = input.lat;
  if (input.lng !== undefined) data.lng = input.lng;
  if (input.cityId !== undefined) data.cityId = input.cityId;
  if (input.contacts !== undefined) data.contacts = input.contacts as never;

  return db.businessProfile.update({ where: { id: businessId }, data: data as never });
}

// ─── Business listings ────────────────────────────────────────────────────────

export async function getBusinessListings(businessId: string, cursor?: string, limit = 20) {
  const { paginate } = await import('../../shared/pagination');
  const { decodeCursor } = await import('../../shared/pagination');
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const rows = await db.listing.findMany({
    where: { businessId, status: 'ACTIVE', deletedAt: null },
    orderBy: { publishedAt: 'desc' },
    skip: offset,
    take: limit + 1,
    include: { media: { where: { isCover: true }, take: 1 } },
  });
  const { data, nextCursor, hasMore } = paginate(rows, limit, offset);
  return {
    items: data.map((l) => ({
      id: l.id,
      readableId: `MARBOU-${String(l.publicSeq).padStart(5, '0')}`,
      title: l.title,
      price: l.price,
      currency: l.currency,
      coverUrl: l.media[0]?.url ?? null,
      publishedAt: l.publishedAt,
    })),
    nextCursor, hasMore,
  };
}

// ─── Staff invite ─────────────────────────────────────────────────────────────

export async function inviteStaff(businessId: string, actorId: string, email: string, role: string) {
  const actorRole = await businessRole(actorId, businessId);
  if (actorRole !== 'OWNER') throw E.notFound('NOT_FOUND');

  if (role === 'OWNER') throw E.badRequest('INVALID_ROLE');

  const biz = await db.businessProfile.findUnique({ where: { id: businessId } });
  if (!biz) throw E.notFound('NOT_FOUND');

  // Prevent inviting existing accepted members (case-insensitive email match)
  const normalizedInviteEmail = email.toLowerCase().trim();
  const existing = await db.businessStaff.findFirst({
    where: { businessId, email: { equals: normalizedInviteEmail, mode: 'insensitive' } },
  });
  if (existing?.acceptedAt) throw E.conflict('ALREADY_MEMBER');
  // Also block inviting the owner's own email
  const ownerUser = await db.user.findUnique({ where: { id: biz.ownerId }, select: { email: true } });
  if (ownerUser?.email && ownerUser.email.toLowerCase() === normalizedInviteEmail) throw E.conflict('ALREADY_MEMBER');

  const ttlDays = await settings.get<number>('business.inviteTtlDays', 7);
  const token = randomBytes(32).toString('hex');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const expiresAt = new Date(Date.now() + ttlDays * 86400000);

  const normalizedEmail = normalizedInviteEmail;
  await db.businessStaff.upsert({
    where: { businessId_email: { businessId, email: normalizedEmail } },
    create: { businessId, email: normalizedEmail, role, inviteTokenHash: tokenHash, inviteExpiresAt: expiresAt },
    update: { role, inviteTokenHash: tokenHash, inviteExpiresAt: expiresAt, acceptedAt: null },
  });

  const link = `${env.PUBLIC_WEB_URL}/business/join?token=${token}`;
  sendEmail(normalizedEmail, `Invitation to join ${biz.name}`, `You have been invited to join ${biz.name}. Click here: ${link}`).catch(() => {});

  // Always store for dev helpers (endpoint only exposed when DEV_HELPERS=true)
  storeLastOtp(normalizedEmail, 'BUSINESS_INVITE', token);

  return { ok: true };
}

export async function acceptInvite(token: string, userId: string) {
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const staff = await db.businessStaff.findUnique({ where: { inviteTokenHash: tokenHash } });
  if (!staff || !staff.inviteExpiresAt || staff.inviteExpiresAt < new Date()) throw E.badRequest('INVALID_INVITE');
  if (staff.acceptedAt) throw E.badRequest('INVALID_INVITE');

  const user = await db.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!user?.email || user.email.toLowerCase() !== staff.email.toLowerCase()) throw E.forbidden('EMAIL_MISMATCH');

  await db.businessStaff.update({
    where: { id: staff.id },
    data: { userId, acceptedAt: new Date(), inviteTokenHash: null },
  });

  const biz = await db.businessProfile.findUnique({ where: { id: staff.businessId }, select: { name: true, ownerId: true } });
  if (biz) {
    const { notify } = await import('../../shared/notify');
    notify(biz.ownerId, 'business_staff_joined', { email: staff.email, name: biz.name }, {
      dedupeKey: `business_staff_joined:${staff.id}`,
      data: { businessId: staff.businessId },
    }).catch(() => {});
  }

  return { ok: true };
}

export async function listStaff(businessId: string, actorId: string) {
  const role = await businessRole(actorId, businessId);
  if (!roleAtLeast(role, 'MANAGER')) throw E.notFound('NOT_FOUND');
  return db.businessStaff.findMany({
    where: { businessId },
    select: { id: true, email: true, role: true, acceptedAt: true, createdAt: true, userId: true },
  });
}

export async function patchStaff(businessId: string, staffId: string, actorId: string, role: string) {
  const actorRole = await businessRole(actorId, businessId);
  if (actorRole !== 'OWNER') throw E.notFound('NOT_FOUND');
  const staff = await db.businessStaff.findUnique({ where: { id: staffId } });
  if (!staff || staff.businessId !== businessId) throw E.notFound('NOT_FOUND');
  if (staff.role === 'OWNER') throw E.forbidden('WRONG_ACTOR');
  return db.businessStaff.update({ where: { id: staffId }, data: { role } });
}

export async function removeStaff(businessId: string, staffId: string, actorId: string) {
  const actorRole = await businessRole(actorId, businessId);
  if (actorRole !== 'OWNER') throw E.notFound('NOT_FOUND');
  const staff = await db.businessStaff.findUnique({ where: { id: staffId } });
  if (!staff || staff.businessId !== businessId) throw E.notFound('NOT_FOUND');
  if (staff.role === 'OWNER') throw E.forbidden('WRONG_ACTOR');
  await db.businessStaff.delete({ where: { id: staffId } });
  return { ok: true };
}

// ─── Business threads (inbox) ─────────────────────────────────────────────────

export async function getBusinessThreads(businessId: string, actorId: string, cursor?: string, limit = 20) {
  const role = await businessRole(actorId, businessId);
  if (!roleAtLeast(role, 'SUPPORT')) throw E.notFound('NOT_FOUND');

  const offset = cursor ? parseInt(Buffer.from(cursor, 'base64url').toString(), 10) : 0;
  const rows = await db.chatThread.findMany({
    where: { businessId },
    orderBy: { lastMessageAt: 'desc' },
    skip: offset,
    take: limit + 1,
    include: {
      buyer: { select: { id: true, fullName: true, avatarUrl: true } },
      listing: { select: { id: true, publicSeq: true, title: true } },
      messages: { orderBy: { sentAt: 'desc' }, take: 1 },
    },
  });

  const { data, nextCursor, hasMore } = paginate(rows, limit, offset);
  return {
    data: data.map((t) => ({
      id: t.id,
      buyer: { id: t.buyer.id, fullName: t.buyer.fullName, avatarUrl: t.buyer.avatarUrl },
      listing: t.listing ? { id: t.listing.id, readableId: `MARBOU-${String(t.listing.publicSeq).padStart(5, '0')}`, title: t.listing.title } : null,
      lastMessage: t.messages[0] ? { body: t.messages[0].body, sentAt: t.messages[0].sentAt } : null,
      lastMessageAt: t.lastMessageAt,
    })),
    nextCursor, hasMore,
  };
}

// ─── Analytics ────────────────────────────────────────────────────────────────

export async function getAnalytics(businessId: string, actorId: string, from: Date, to: Date) {
  const role = await businessRole(actorId, businessId);
  if (!roleAtLeast(role, 'MANAGER')) throw E.notFound('NOT_FOUND');

  const minBucket = await settings.get<number>('analytics.minBucket', 5);

  const listings = await db.listing.findMany({
    where: { businessId, deletedAt: null },
    select: { id: true, publicSeq: true, title: true, cityId: true },
  });
  const listingIds = listings.map((l) => l.id);

  if (listingIds.length === 0) {
    return { views: 0, uniqueViews: 0, leads: { chat: 0, whatsapp: 0, call: 0, total: 0 }, conversion: 0, topListings: [], searchImpressions: 0, audienceCities: [] };
  }

  // Views
  const viewEvents = await db.analyticsEvent.count({
    where: { type: 'listing_view', listingId: { in: listingIds }, createdAt: { gte: from, lte: to } },
  });

  // Unique views (distinct viewerKey per listing-day)
  const uniqueViewRows = await db.listingView.findMany({
    where: { listingId: { in: listingIds }, createdAt: { gte: from, lte: to } },
    select: { listingId: true, viewerKey: true, day: true },
    distinct: ['listingId', 'viewerKey', 'day'],
  });
  const uniqueViews = uniqueViewRows.length;

  // Leads by channel
  const leadEvents = await db.analyticsEvent.findMany({
    where: { type: 'lead', listingId: { in: listingIds }, createdAt: { gte: from, lte: to } },
    select: { props: true, listingId: true },
  });
  let chat = 0, whatsapp = 0, call = 0;
  const leadsByListing = new Map<string, number>();
  for (const e of leadEvents) {
    const p = e.props as Record<string, unknown>;
    if (p.channel === 'CHAT') chat++;
    else if (p.channel === 'WHATSAPP') whatsapp++;
    else if (p.channel === 'CALL') call++;
    if (e.listingId) leadsByListing.set(e.listingId, (leadsByListing.get(e.listingId) ?? 0) + 1);
  }
  const total = chat + whatsapp + call;
  const conversion = uniqueViews > 0 ? total / uniqueViews : 0;

  // Search impressions
  const searchImpressions = await db.analyticsEvent.count({
    where: { type: 'search_impression', listingId: { in: listingIds }, createdAt: { gte: from, lte: to } },
  });

  // Top listings
  const viewsByListing = new Map<string, number>();
  for (const e of await db.analyticsEvent.findMany({
    where: { type: 'listing_view', listingId: { in: listingIds }, createdAt: { gte: from, lte: to } },
    select: { listingId: true },
  })) {
    if (e.listingId) viewsByListing.set(e.listingId, (viewsByListing.get(e.listingId) ?? 0) + 1);
  }

  const topListings = listings
    .map((l) => ({ id: l.id, readableId: `MARBOU-${String(l.publicSeq).padStart(5, '0')}`, title: l.title, views: viewsByListing.get(l.id) ?? 0, leads: leadsByListing.get(l.id) ?? 0 }))
    .sort((a, b) => b.leads - a.leads)
    .slice(0, 10);

  // Audience cities (aggregated, minBucket filter)
  const cityEvents = await db.analyticsEvent.findMany({
    where: { type: 'listing_view', listingId: { in: listingIds }, createdAt: { gte: from, lte: to }, cityId: { not: null } },
    select: { cityId: true },
  });
  const cityCount = new Map<string, number>();
  for (const e of cityEvents) {
    if (e.cityId) cityCount.set(e.cityId, (cityCount.get(e.cityId) ?? 0) + 1);
  }
  const cityIds = [...cityCount.keys()].filter((id) => (cityCount.get(id) ?? 0) >= minBucket);
  const places = await db.place.findMany({ where: { id: { in: cityIds } }, select: { id: true, nameEn: true, nameAr: true } });
  const placeMap = new Map(places.map((p) => [p.id, p]));
  const audienceCities = cityIds
    .map((id) => ({ cityId: id, name: placeMap.get(id)?.nameEn ?? id, count: cityCount.get(id) ?? 0 }))
    .sort((a, b) => b.count - a.count);

  return { views: viewEvents, uniqueViews, leads: { chat, whatsapp, call, total }, conversion, topListings, searchImpressions, audienceCities };
}

// ─── Business thread message ─────────────────────────────────────────────────

export async function sendBusinessMessage(
  businessId: string,
  threadId: string,
  staffUserId: string,
  body: string,
  idempotencyKey?: string,
) {
  const role = await businessRole(staffUserId, businessId);
  if (!roleAtLeast(role, 'SUPPORT')) throw E.notFound('NOT_FOUND');

  const thread = await db.chatThread.findUnique({ where: { id: threadId } });
  if (!thread || thread.businessId !== businessId) throw E.notFound('NOT_FOUND');

  const ikey = idempotencyKey ?? `biz-${staffUserId}-${Date.now()}`;
  const existing = await db.chatMessage.findFirst({
    where: { senderId: thread.sellerId, idempotencyKey: ikey },
  });
  if (existing) return existing;

  const msg = await db.chatMessage.create({
    data: {
      threadId,
      senderId: thread.sellerId,
      type: 'TEXT',
      body,
      idempotencyKey: ikey,
      handledByStaffId: staffUserId,
    },
  });

  await db.chatThread.update({ where: { id: threadId }, data: { lastMessageAt: new Date() } });

  // Emit socket and notify buyer
  const { setEmitter: _se, ...chatSvc } = await import('../chat/service');
  const buyerId = thread.buyerId;
  const sender = await db.user.findUnique({ where: { id: thread.sellerId }, select: { fullName: true } });
  const { notify: notifyFn } = await import('../../shared/notify');
  const minuteBucket = Math.floor(Date.now() / 60_000);
  notifyFn(buyerId, 'new_message',
    { senderName: sender?.fullName ?? '', preview: body.slice(0, 60) },
    { dedupeKey: `biz-msg:${threadId}:${minuteBucket}`, data: { threadId, messageId: msg.id } },
  ).catch(() => {});

  return { id: msg.id, body: msg.body, sentAt: msg.sentAt };
}

export async function getAnalyticsCsv(businessId: string, actorId: string, from: Date, to: Date): Promise<string> {
  const data = await getAnalytics(businessId, actorId, from, to);

  function csvCell(v: unknown): string {
    const s = String(v ?? '');
    // CSV injection protection
    const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
    return `"${safe.replace(/"/g, '""')}"`;
  }

  const lines: string[] = [
    'metric,value',
    `views,${data.views}`,
    `uniqueViews,${data.uniqueViews}`,
    `leads.chat,${data.leads.chat}`,
    `leads.whatsapp,${data.leads.whatsapp}`,
    `leads.call,${data.leads.call}`,
    `leads.total,${data.leads.total}`,
    `conversion,${data.conversion.toFixed(4)}`,
    `searchImpressions,${data.searchImpressions}`,
    '',
    'topListings.id,topListings.title,topListings.views,topListings.leads',
    ...data.topListings.map((l) => `${csvCell(l.readableId)},${csvCell(l.title)},${l.views},${l.leads}`),
    '',
    'audienceCities.cityId,audienceCities.name,audienceCities.count',
    ...data.audienceCities.map((c) => `${csvCell(c.cityId)},${csvCell(c.name)},${c.count}`),
  ];
  return lines.join('\n');
}
