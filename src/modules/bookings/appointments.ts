import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { settings } from '../../shared/settings';
import { notify } from '../../shared/notify';
import { transition } from './transitions';
import { bookingDto } from './dto';
import { paginate, decodeCursor } from '../../shared/pagination';

// ─── Timezone helpers ─────────────────────────────────────────────────────────
// Compute the UTC timestamp for "00:00:00 on dateStr in tz" without ever using
// new Date(localIso) (which is server-local) or getDay() (which is UTC).

export function startOfDayInTz(dateStr: string, tz: string): Date {
  // We want the UTC instant that corresponds to midnight in `tz` on `dateStr`.
  // Strategy: build a UTC date at noon, format it in `tz`, then compute the offset.
  // Using noon avoids DST edge cases at midnight.
  const [y, m, d] = dateStr.split('-').map(Number);
  const noonUtc = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));

  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(noonUtc);
  const get = (t: string) => parseInt(parts.find((p) => p.type === t)?.value ?? '0', 10);

  // The local time of noonUtc in tz
  const localNoonMs = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  // offset = localMs - utcMs  (positive means tz is ahead of UTC)
  const offsetMs = localNoonMs - noonUtc.getTime();

  // midnight UTC in tz = UTC midnight - offset
  const midnightUtc = Date.UTC(y, m - 1, d, 0, 0, 0) - offsetMs;
  return new Date(midnightUtc);
}

export function weekdayInTz(dateStr: string, tz: string): string {
  // Returns lowercase 3-letter weekday ('mon', 'tue', ...) for dateStr in tz
  const [y, m, d] = dateStr.split('-').map(Number);
  const noonUtc = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' })
    .format(noonUtc)
    .toLowerCase();
}

// ─── Slot generation ──────────────────────────────────────────────────────────

export async function slotsFor(providerId: string, dateStr: string) {
  const user = await db.user.findUnique({ where: { id: providerId } });
  if (!user?.serviceProfile) throw E.notFound('NOT_FOUND');

  const profile = user.serviceProfile as {
    workingHours: Record<string, [string, string][]>;
    slotMinutes: number;
    capacityPerSlot: number;
    timezone: string;
    isActive: boolean;
  };

  if (!profile.isActive) return [];

  const tz = profile.timezone ?? 'Africa/Khartoum';
  const dayOfWeek = weekdayInTz(dateStr, tz);
  const ranges: [string, string][] = profile.workingHours?.[dayOfWeek] ?? [];

  const dayStart = startOfDayInTz(dateStr, tz);

  const slots: Date[] = [];
  for (const [from, to] of ranges) {
    const [fh, fm] = from.split(':').map(Number);
    const [th, tm] = to.split(':').map(Number);
    let cur = new Date(dayStart.getTime() + (fh * 60 + fm) * 60000);
    const end = new Date(dayStart.getTime() + (th * 60 + tm) * 60000);
    // Slot must fit entirely within the range (start + slotMinutes <= range end)
    while (cur.getTime() + profile.slotMinutes * 60000 <= end.getTime()) {
      slots.push(new Date(cur));
      cur = new Date(cur.getTime() + profile.slotMinutes * 60000);
    }
  }

  const now = new Date();
  // Only filter past slots if the date is today in the provider's timezone
  const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(now);
  const futureSlots = dateStr === todayStr ? slots.filter((s) => s > now) : slots;
  if (futureSlots.length === 0) return [];

  const bookings = await db.booking.findMany({
    where: {
      providerId,
      kind: 'APPOINTMENT',
      status: { in: ['REQUESTED', 'CONFIRMED'] },
      startsAt: { in: futureSlots },
    },
    select: { startsAt: true },
  });

  const countMap = new Map<number, number>();
  for (const b of bookings) {
    const k = b.startsAt.getTime();
    countMap.set(k, (countMap.get(k) ?? 0) + 1);
  }

  return futureSlots
    .map((s) => ({ startsAt: s, remaining: profile.capacityPerSlot - (countMap.get(s.getTime()) ?? 0) }))
    .filter((s) => s.remaining > 0);
}

// ─── Service profile ──────────────────────────────────────────────────────────

export async function putServiceProfile(userId: string, input: Record<string, unknown>) {
  const tz = (input.timezone as string) ?? 'Africa/Khartoum';
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { throw E.badRequest('VALIDATION_ERROR'); }

  const wh = input.workingHours as Record<string, [string, string][]> | undefined;
  const VALID_DAYS = new Set(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
  const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (wh) {
    for (const [day, ranges] of Object.entries(wh)) {
      if (!VALID_DAYS.has(day)) throw E.badRequest('VALIDATION_ERROR');
      for (const r of ranges) {
        if (!Array.isArray(r) || r.length !== 2) throw E.badRequest('VALIDATION_ERROR');
        if (!HH_MM.test(r[0]) || !HH_MM.test(r[1])) throw E.badRequest('VALIDATION_ERROR');
        if (r[0] >= r[1]) throw E.badRequest('VALIDATION_ERROR');
      }
      const sorted = [...ranges].sort((a, b) => a[0].localeCompare(b[0]));
      for (let i = 1; i < sorted.length; i++) {
        if (sorted[i][0] < sorted[i - 1][1]) throw E.badRequest('VALIDATION_ERROR');
      }
    }
  }

  const profile = {
    name: input.name,
    services: input.services ?? [],
    workingHours: wh ?? {},
    slotMinutes: input.slotMinutes ?? 60,
    capacityPerSlot: input.capacityPerSlot ?? 1,
    timezone: tz,
    isActive: input.isActive ?? true,
  };

  await db.user.update({ where: { id: userId }, data: { serviceProfile: profile as never } });

  const u = await db.user.findUnique({ where: { id: userId }, select: { capabilities: true } });
  if (!u!.capabilities.includes('SERVICE_PROVIDER' as never)) {
    await db.user.update({ where: { id: userId }, data: { capabilities: { push: 'SERVICE_PROVIDER' as never } } });
  }

  return profile;
}

export async function getServiceProfile(userId: string) {
  const user = await db.user.findUnique({ where: { id: userId }, select: { serviceProfile: true } });
  if (!user?.serviceProfile) throw E.notFound('NOT_FOUND');
  return user.serviceProfile;
}

export async function getPublicProvider(userId: string) {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { id: true, fullName: true, avatarUrl: true, serviceProfile: true, ratingAvg: true, ratingCount: true },
  });
  if (!user?.serviceProfile) throw E.notFound('NOT_FOUND');
  const p = user.serviceProfile as Record<string, unknown>;
  if (!p.isActive) throw E.notFound('NOT_FOUND');
  return {
    id: user.id, fullName: user.fullName, avatarUrl: user.avatarUrl,
    name: p.name, services: p.services, workingHours: p.workingHours,
    slotMinutes: p.slotMinutes, capacityPerSlot: p.capacityPerSlot, timezone: p.timezone,
    rating: { avg: user.ratingAvg, count: user.ratingCount },
  };
}

// ─── Create appointment ───────────────────────────────────────────────────────

export async function createAppointment(
  userId: string,
  input: { providerId: string; serviceKey: string; startsAt: string; vehicleInfo?: string; issue: string; imageMediaIds?: string[] },
) {
  if (input.providerId === userId) throw E.rule('CANNOT_REQUEST_SELF');

  const block = await db.blockedUser.findFirst({
    where: { OR: [{ blockerId: userId, blockedId: input.providerId }, { blockerId: input.providerId, blockedId: userId }] },
  });
  if (block) throw E.forbidden('CANNOT_REQUEST_USER');

  const provider = await db.user.findUnique({ where: { id: input.providerId }, select: { serviceProfile: true } });
  if (!provider?.serviceProfile) throw E.notFound('NOT_FOUND');
  const profile = provider.serviceProfile as { capacityPerSlot: number; slotMinutes: number; isActive: boolean; timezone: string };
  if (!profile.isActive) throw E.notFound('NOT_FOUND');

  const startsAt = new Date(input.startsAt);
  if (isNaN(startsAt.getTime())) throw E.rule('INVALID_SLOT');

  // Derive the date string in the PROVIDER's timezone
  const tz = profile.timezone ?? 'Africa/Khartoum';
  const dateStr = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(startsAt);

  const available = await slotsFor(input.providerId, dateStr);
  if (!available.find((s) => s.startsAt.getTime() === startsAt.getTime())) throw E.rule('INVALID_SLOT');

  const endsAt = new Date(startsAt.getTime() + (profile.slotMinutes ?? 60) * 60000);

  // Validate images BEFORE the transaction (spec 4g: attach inside transaction)
  const imageMediaIds = input.imageMediaIds ?? [];
  if (imageMediaIds.length > 5) throw E.badRequest('VALIDATION_ERROR');
  for (const mid of imageMediaIds) {
    const asset = await db.mediaAsset.findUnique({ where: { id: mid } });
    if (!asset || asset.ownerId !== userId || asset.kind !== 'IMAGE') throw E.badRequest('MEDIA_NOT_OWNED');
  }

  const booking = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM "User" WHERE id = ${input.providerId} FOR UPDATE`;
    const count = await tx.booking.count({
      where: { providerId: input.providerId, kind: 'APPOINTMENT', status: { in: ['REQUESTED', 'CONFIRMED'] }, startsAt },
    });
    if (count >= profile.capacityPerSlot) throw E.conflict('SLOT_FULL');

    // Attach images inside the transaction (spec 4g)
    for (const mid of imageMediaIds) {
      await tx.mediaAsset.update({ where: { id: mid }, data: { attachedAt: new Date() } });
    }

    return tx.booking.create({
      data: {
        kind: 'APPOINTMENT', providerId: input.providerId, userId,
        startsAt, endsAt, status: 'REQUESTED',
        details: { serviceKey: input.serviceKey, vehicleInfo: input.vehicleInfo, issue: input.issue, imageMediaIds } as never,
      },
    });
  });

  const u = await db.user.findUnique({ where: { id: userId }, select: { fullName: true } });
  notify(input.providerId, 'appointment_requested', { name: u?.fullName ?? '' }, {
    dedupeKey: `appointment_requested:${booking.id}:REQUESTED`,
    data: { bookingId: booking.id },
  }).catch(() => {});

  return bookingDto(booking.id, userId);
}

// ─── List / get ───────────────────────────────────────────────────────────────

export async function listAppointments(userId: string, role: 'user' | 'provider', cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const where = role === 'user' ? { userId, kind: 'APPOINTMENT' } : { providerId: userId, kind: 'APPOINTMENT' };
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
      counterpart: role === 'user'
        ? { id: b.provider.id, fullName: b.provider.fullName, avatarUrl: b.provider.avatarUrl }
        : b.user ? { id: b.user.id, fullName: b.user.fullName, avatarUrl: b.user.avatarUrl } : null,
      startsAt: b.startsAt, endsAt: b.endsAt, details: b.details, createdAt: b.createdAt,
    })),
    nextCursor, hasMore,
  };
}

export async function getAppointment(bookingId: string, viewerId: string) {
  const dto = await bookingDto(bookingId, viewerId);
  if (!dto) throw E.notFound('NOT_FOUND');
  return dto;
}

// ─── Patch appointment ────────────────────────────────────────────────────────

export async function patchAppointment(bookingId: string, actorId: string, action: string, proposedStartsAt?: string) {
  const booking = await db.booking.findUnique({ where: { id: bookingId } });
  if (!booking || booking.kind !== 'APPOINTMENT') throw E.notFound('NOT_FOUND');
  if (booking.providerId !== actorId && booking.userId !== actorId) throw E.notFound('NOT_FOUND');

  const isProvider = booking.providerId === actorId;

  // Time checks come AFTER state/actor validation (spec item 2)
  if ((action === 'COMPLETED' || action === 'NO_SHOW') && isProvider) {
    if (new Date() < booking.startsAt) throw E.rule('NOT_STARTED_YET');
  }

  // USER_CONFIRM: user confirms after completion (sets confirmedAt, status stays COMPLETED)
  if (action === 'USER_CONFIRM') {
    if (isProvider) throw E.forbidden('WRONG_ACTOR');
    if (booking.status !== 'COMPLETED') throw E.conflict('INVALID_TRANSITION');
    const windowHours = await settings.get<number>('appointments.confirmWindowHours', 72);
    if (!booking.completedAt || Date.now() - booking.completedAt.getTime() > windowHours * 3600000) {
      throw E.conflict('INVALID_TRANSITION');
    }
    await transition(bookingId, 'USER_CONFIRM', actorId);
    return bookingDto(bookingId, actorId);
  }

  // DISPUTE: only within confirm window after completion
  if (action === 'DISPUTED') {
    if (isProvider) throw E.forbidden('WRONG_ACTOR');
    if (booking.status !== 'COMPLETED') throw E.conflict('INVALID_TRANSITION');
    const windowHours = await settings.get<number>('appointments.confirmWindowHours', 72);
    if (!booking.completedAt || Date.now() - booking.completedAt.getTime() > windowHours * 3600000) {
      throw E.conflict('INVALID_TRANSITION');
    }
  }

  // PROPOSE (RESCHEDULE_PROPOSED)
  if (action === 'RESCHEDULE_PROPOSED') {
    if (!isProvider) throw E.forbidden('WRONG_ACTOR');
    if (!proposedStartsAt) throw E.badRequest('VALIDATION_ERROR');
    const newStart = new Date(proposedStartsAt);
    const prof = (await db.user.findUnique({ where: { id: actorId }, select: { serviceProfile: true } }))?.serviceProfile as { slotMinutes: number; timezone: string };
    const tz = prof?.timezone ?? 'Africa/Khartoum';
    const dateStr = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(newStart);
    const available = await slotsFor(actorId, dateStr);
    if (!available.find((s) => s.startsAt.getTime() === newStart.getTime())) throw E.rule('INVALID_SLOT');
    const newEnd = new Date(newStart.getTime() + (prof?.slotMinutes ?? 60) * 60000);
    const ctx = { details: { ...(booking.details as object), proposedStartsAt, proposedEndsAt: newEnd.toISOString() } as never };
    await transition(bookingId, action, actorId, ctx);
    return bookingDto(bookingId, actorId);
  }

  // ACCEPT_PROPOSAL (user accepts reschedule → CONFIRMED with new time)
  // Only enter this branch when the booking is actually in RESCHEDULE_PROPOSED state.
  // If not, fall through to transition() which will correctly return WRONG_ACTOR.
  if (action === 'CONFIRMED' && !isProvider && booking.status === 'RESCHEDULE_PROPOSED') {
    const details = booking.details as Record<string, unknown>;
    if (!details.proposedStartsAt) throw E.conflict('INVALID_TRANSITION');

    const newStart = new Date(details.proposedStartsAt as string);
    const prof = (await db.user.findUnique({ where: { id: booking.providerId }, select: { serviceProfile: true } }))?.serviceProfile as { capacityPerSlot: number; slotMinutes: number };

    // Capacity check + apply in one transaction
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM "User" WHERE id = ${booking.providerId} FOR UPDATE`;
      const count = await tx.booking.count({
        where: { providerId: booking.providerId, kind: 'APPOINTMENT', status: { in: ['REQUESTED', 'CONFIRMED'] }, startsAt: newStart, id: { not: bookingId } },
      });
      if (count >= (prof?.capacityPerSlot ?? 1)) throw E.conflict('SLOT_FULL');
      const newEnd = new Date(newStart.getTime() + (prof?.slotMinutes ?? 60) * 60000);
      // Atomic update: only if still RESCHEDULE_PROPOSED
      const result = await tx.booking.updateMany({
        where: { id: bookingId, status: 'RESCHEDULE_PROPOSED' },
        data: { startsAt: newStart, endsAt: newEnd, status: 'CONFIRMED', updatedAt: new Date() },
      });
      if (result.count === 0) throw E.conflict('INVALID_TRANSITION');
    });

    // Notify provider
    notify(booking.providerId, 'appointment_confirmed', {}, {
      dedupeKey: `appointment_confirmed:${bookingId}:CONFIRMED`,
      data: { bookingId },
    }).catch(() => {});

    return bookingDto(bookingId, actorId);
  }

  await transition(bookingId, action, actorId);
  return bookingDto(bookingId, actorId);
}
