import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { settings } from '../../shared/settings';
import { notify } from '../../shared/notify';
import { transition } from './transitions';
import { bookingDto } from './dto';
import { paginate } from '../../shared/pagination';

const HOTEL_SLUGS = ['hotels', 'hotel', 'accommodation', 'accommodations'];

async function isHotelListing(listing: { categoryId: string }) {
  let catId: string | null = listing.categoryId;
  while (catId) {
    const cat: { slug: string; parentId: string | null } | null = await db.category.findUnique({ where: { id: catId }, select: { slug: true, parentId: true } });
    if (!cat) break;
    if (HOTEL_SLUGS.some((s) => cat.slug.toLowerCase().includes(s))) return true;
    catId = cat.parentId;
  }
  return false;
}

// ─── Create inquiry ───────────────────────────────────────────────────────────

export async function createInquiry(
  guestId: string,
  listingId: string,
  input: { checkIn: string; checkOut: string; guests: number; message?: string },
) {
  const listing = await db.listing.findUnique({
    where: { id: listingId },
    include: { owner: { select: { id: true, status: true } } },
  });
  if (!listing || listing.deletedAt || listing.status !== 'ACTIVE') throw E.notFound('LISTING_NOT_FOUND');
  if (listing.ownerId === guestId) throw E.rule('CANNOT_REQUEST_SELF');

  const block = await db.blockedUser.findFirst({
    where: { OR: [{ blockerId: guestId, blockedId: listing.ownerId }, { blockerId: listing.ownerId, blockedId: guestId }] },
  });
  if (block) throw E.forbidden('CANNOT_REQUEST_USER');

  if (!(await isHotelListing(listing))) throw E.rule('LISTING_NOT_FOUND');

  const checkIn = new Date(input.checkIn);
  const checkOut = new Date(input.checkOut);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (isNaN(checkIn.getTime()) || isNaN(checkOut.getTime())) throw E.badRequest('INVALID_DATES');
  if (checkIn < today || checkOut <= checkIn) throw E.badRequest('INVALID_DATES');
  if (input.guests < 1) throw E.badRequest('VALIDATION_ERROR');

  const attrs = listing.dynamicAttributes as Record<string, unknown>;
  if (attrs.capacity && input.guests > Number(attrs.capacity)) throw E.badRequest('VALIDATION_ERROR');

  const booking = await db.booking.create({
    data: {
      kind: 'INQUIRY',
      listingId,
      providerId: listing.ownerId,
      userId: guestId,
      startsAt: checkIn,
      endsAt: checkOut,
      status: 'SENT',
      details: { guests: input.guests, message: input.message, title: listing.title } as never,
    },
  });

  notify(listing.ownerId, 'inquiry_received', { title: listing.title }, {
    dedupeKey: `inquiry_received:${booking.id}:SENT`,
    data: { bookingId: booking.id },
  }).catch(() => {});

  return bookingDto(booking.id, guestId);
}

// ─── List / get inquiries ─────────────────────────────────────────────────────

export async function listInquiries(userId: string, role: 'guest' | 'host', cursor?: string, limit = 20) {
  const offset = cursor ? parseInt(Buffer.from(cursor, 'base64url').toString(), 10) : 0;
  const where = role === 'guest' ? { userId, kind: 'INQUIRY' } : { providerId: userId, kind: 'INQUIRY' };
  const rows = await db.booking.findMany({
    where, orderBy: { createdAt: 'desc' }, skip: offset, take: limit + 1,
    include: {
      listing: { select: { id: true, publicSeq: true, title: true } },
      provider: { select: { id: true, fullName: true, avatarUrl: true } },
      user: { select: { id: true, fullName: true, avatarUrl: true } },
    },
  });
  const { data, nextCursor, hasMore } = paginate(rows, limit, offset);
  return {
    data: data.map((b) => ({
      id: b.id, kind: b.kind, status: b.status,
      listing: b.listing ? { id: b.listing.id, readableId: `MARBOU-${String(b.listing.publicSeq).padStart(5, '0')}`, title: b.listing.title } : null,
      counterpart: role === 'guest'
        ? { id: b.provider.id, fullName: b.provider.fullName, avatarUrl: b.provider.avatarUrl }
        : b.user ? { id: b.user.id, fullName: b.user.fullName, avatarUrl: b.user.avatarUrl } : null,
      startsAt: b.startsAt, endsAt: b.endsAt, details: b.details, createdAt: b.createdAt,
    })),
    nextCursor, hasMore,
  };
}

export async function getInquiry(bookingId: string, viewerId: string) {
  const dto = await bookingDto(bookingId, viewerId);
  if (!dto) throw E.notFound('NOT_FOUND');
  return dto;
}

// ─── Patch inquiry ────────────────────────────────────────────────────────────

export async function patchInquiry(bookingId: string, actorId: string, action: string) {
  const booking = await db.booking.findUnique({ where: { id: bookingId } });
  if (!booking || booking.kind !== 'INQUIRY') throw E.notFound('NOT_FOUND');
  if (booking.providerId !== actorId && booking.userId !== actorId) throw E.notFound('NOT_FOUND');

  if (action === 'CONFIRMED_STAY') {
    if (booking.providerId !== actorId) throw E.forbidden('WRONG_ACTOR');
    if (new Date() < booking.startsAt) throw E.rule('NOT_STARTED_YET');
  }

  if (action === 'CANCELLED') {
    // Only the guest (userId) may cancel
    if (booking.userId !== actorId) throw E.forbidden('WRONG_ACTOR');
  }

  if (action === 'DISPUTED') {
    const disputeWindowHours = await settings.get<number>('hotels.disputeWindowHours', 72);
    if (!booking.confirmedAt) throw E.conflict('INVALID_TRANSITION');
    const windowMs = disputeWindowHours * 3600000;
    if (Date.now() - booking.confirmedAt.getTime() > windowMs) throw E.conflict('INVALID_TRANSITION');
  }

  await transition(bookingId, action, actorId);
  return bookingDto(bookingId, actorId);
}

// ─── Availability ─────────────────────────────────────────────────────────────

export async function getAvailability(listingId: string, from: string, to: string) {
  const fromDate = new Date(from);
  const toDate = new Date(to);
  if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) throw E.badRequest('VALIDATION_ERROR');
  const diffDays = (toDate.getTime() - fromDate.getTime()) / 86400000;
  if (diffDays > 366 || diffDays < 0) throw E.badRequest('VALIDATION_ERROR');

  const blocks = await db.booking.findMany({
    where: {
      listingId,
      kind: 'BLOCK',
      startsAt: { lte: toDate },
      endsAt: { gte: fromDate },
    },
    orderBy: { startsAt: 'asc' },
    select: { startsAt: true, endsAt: true, details: true },
  });

  return blocks.map((b) => ({
    from: b.startsAt,
    to: b.endsAt,
    note: (b.details as Record<string, unknown>).note ?? null,
  }));
}

export async function putAvailability(
  listingId: string,
  actorId: string,
  blocks: { from: string; to: string; note?: string }[],
) {
  const listing = await db.listing.findUnique({ where: { id: listingId } });
  if (!listing || listing.deletedAt) throw E.notFound('LISTING_NOT_FOUND');

  // Check actor is owner or business member EDITOR+
  const { businessRole } = await import('../business/permissions');
  const isOwner = listing.ownerId === actorId;
  const bizRole = listing.businessId ? await businessRole(actorId, listing.businessId) : null;
  const canEdit = isOwner || ['OWNER', 'MANAGER', 'EDITOR'].includes(bizRole ?? '');
  if (!canEdit) throw E.notFound('LISTING_NOT_FOUND');

  if (blocks.length > 100) throw E.badRequest('VALIDATION_ERROR');

  // Validate blocks
  for (const b of blocks) {
    const f = new Date(b.from);
    const t = new Date(b.to);
    if (isNaN(f.getTime()) || isNaN(t.getTime()) || f >= t) throw E.badRequest('INVALID_DATES');
  }

  // Check overlapping blocks
  const sorted = [...blocks].sort((a, b) => a.from.localeCompare(b.from));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].from < sorted[i - 1].to) throw E.badRequest('INVALID_DATES');
  }

  // Replace all blocks
  await db.booking.deleteMany({ where: { listingId, kind: 'BLOCK' } });
  if (blocks.length > 0) {
    await db.booking.createMany({
      data: blocks.map((b) => ({
        kind: 'BLOCK',
        listingId,
        providerId: listing.ownerId,
        startsAt: new Date(b.from),
        endsAt: new Date(b.to),
        status: 'ACTIVE',
        details: { note: b.note } as never,
      })),
    });
  }

  return { ok: true, count: blocks.length };
}
