import { z } from 'zod';
import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { settings } from '../../shared/settings';
import { notify } from '../../shared/notify';
import { transition } from './transitions';
import { bookingDto } from './dto';
import { paginate, decodeCursor } from '../../shared/pagination';

// ─── Counter schema ───────────────────────────────────────────────────────────

const counterSchema = z.object({
  dailyRate: z.number().positive().optional(),
  deposit: z.number().nonnegative().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  notes: z.string().max(1000).optional(),
}).strict();

// ─── Create rental request ────────────────────────────────────────────────────

export async function createRentalRequest(
  renterId: string,
  listingId: string,
  input: {
    startDate: string;
    endDate: string;
    withDriver?: boolean;
    pickupPreference?: string;
    notes?: string;
  },
) {
  const listing = await db.listing.findUnique({
    where: { id: listingId },
    include: { owner: { select: { id: true, status: true } } },
  });
  if (!listing || listing.deletedAt || listing.status !== 'ACTIVE') throw E.notFound('LISTING_NOT_FOUND');

  // Only RENT listings accept rental requests
  if (listing.listingType !== 'RENT') throw E.rule('LISTING_NOT_RENTABLE');

  if (listing.ownerId === renterId) throw E.rule('CANNOT_REQUEST_SELF');

  const block = await db.blockedUser.findFirst({
    where: { OR: [{ blockerId: renterId, blockedId: listing.ownerId }, { blockerId: listing.ownerId, blockedId: renterId }] },
  });
  if (block) throw E.forbidden('CANNOT_REQUEST_USER');

  const start = new Date(input.startDate);
  const end = new Date(input.endDate);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const maxDays = await settings.get<number>('rentals.maxDays', 365);

  if (isNaN(start.getTime()) || isNaN(end.getTime())) throw E.badRequest('INVALID_DATES');
  if (start < today) throw E.badRequest('INVALID_DATES');
  if (end <= start) throw E.badRequest('INVALID_DATES');
  const days = Math.ceil((end.getTime() - start.getTime()) / 86400000);
  if (days > maxDays) throw E.rule('INVALID_DATES');

  const attrs = listing.dynamicAttributes as Record<string, unknown>;
  const termsSnapshot = {
    title: listing.title,
    readableId: `MARBOU-${String(listing.publicSeq).padStart(5, '0')}`,
    currency: listing.currency,
    dailyRate: attrs.dailyRate ?? listing.price,
    weeklyRate: attrs.weeklyRate,
    monthlyRate: attrs.monthlyRate,
    deposit: attrs.deposit,
    mileageCapKm: attrs.mileageCapKm,
    withDriver: input.withDriver ?? attrs.withDriver,
    conditions: attrs.conditions,
  };

  const booking = await db.booking.create({
    data: {
      kind: 'RENTAL',
      listingId,
      providerId: listing.ownerId,
      userId: renterId,
      startsAt: start,
      endsAt: end,
      status: 'REQUESTED',
      details: { termsSnapshot, pickupPreference: input.pickupPreference, notes: input.notes } as never,
    },
  });

  notify(listing.ownerId, 'rental_request', { title: listing.title }, {
    dedupeKey: `rental_request:${booking.id}:REQUESTED`,
    data: { bookingId: booking.id },
  }).catch(() => {});

  return bookingDto(booking.id, renterId);
}

// ─── List rental requests ─────────────────────────────────────────────────────

export async function listRentalRequests(userId: string, role: 'renter' | 'owner', cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const where = role === 'renter' ? { userId, kind: 'RENTAL' } : { providerId: userId, kind: 'RENTAL' };

  const rows = await db.booking.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    skip: offset,
    take: limit + 1,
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
      counterpart: role === 'renter'
        ? { id: b.provider.id, fullName: b.provider.fullName, avatarUrl: b.provider.avatarUrl }
        : b.user ? { id: b.user.id, fullName: b.user.fullName, avatarUrl: b.user.avatarUrl } : null,
      startsAt: b.startsAt, endsAt: b.endsAt, details: b.details, createdAt: b.createdAt,
    })),
    nextCursor,
    hasMore,
  };
}

// ─── Get single rental request ────────────────────────────────────────────────

export async function getRentalRequest(bookingId: string, viewerId: string) {
  const dto = await bookingDto(bookingId, viewerId);
  if (!dto) throw E.notFound('NOT_FOUND');
  return dto;
}

// ─── Patch rental request ─────────────────────────────────────────────────────
// Spec action names: ACCEPT, DECLINE, COUNTER, CANCEL, COMPLETE
// Maps to internal statuses: ACCEPTED, DECLINED, COUNTERED, CANCELLED, COMPLETED

export async function patchRentalRequest(
  bookingId: string,
  actorId: string,
  action: string,
  counter?: Record<string, unknown>,
) {
  const booking = await db.booking.findUnique({ where: { id: bookingId } });
  if (!booking || booking.kind !== 'RENTAL') throw E.notFound('NOT_FOUND');
  if (booking.providerId !== actorId && booking.userId !== actorId) throw E.notFound('NOT_FOUND');

  const isProvider = booking.providerId === actorId;

  // State/actor validation FIRST (spec item 2) — before time checks
  // COMPLETE: must be ACCEPTED (state check), then time check
  if (action === 'COMPLETED') {
    if (!isProvider) throw E.forbidden('WRONG_ACTOR');
    if (booking.status !== 'ACCEPTED') throw E.conflict('INVALID_TRANSITION');
    if (new Date() < booking.endsAt) throw E.rule('NOT_ENDED_YET');
  }

  const ctx: Record<string, unknown> = {};

  if (action === 'COUNTERED') {
    if (counter !== undefined) {
      const parsed = counterSchema.safeParse(counter);
      if (!parsed.success) throw E.badRequest('VALIDATION_ERROR', parsed.error.flatten().fieldErrors);
    }
    const existing = booking.details as Record<string, unknown>;
    ctx.details = { ...existing, counter: counter ?? {} } as never;
  }

  // When renter accepts a counter, store agreedTerms
  if (action === 'ACCEPTED' && !isProvider) {
    const existing = booking.details as Record<string, unknown>;
    const counterTerms = existing.counter as Record<string, unknown> | undefined;
    if (counterTerms) {
      ctx.details = { ...existing, agreedTerms: counterTerms } as never;
    }
  }

  await transition(bookingId, action, actorId, Object.keys(ctx).length ? ctx : undefined);
  return bookingDto(bookingId, actorId);
}
