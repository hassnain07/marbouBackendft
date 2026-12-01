import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { notify } from '../../shared/notify';
import { audit } from '../../shared/audit';

// ─── Transition tables ────────────────────────────────────────────────────────

type ActorRole = 'provider' | 'user';

interface TransitionRule {
  from: string[];
  to: string;
  actor: ActorRole | 'any';
  sets?: Record<string, unknown>;
  notifyProvider?: string;
  notifyUser?: string;
  // When true, status is NOT changed (e.g. USER_CONFIRM keeps COMPLETED)
  keepStatus?: boolean;
}

// Spec action names map to internal status values.
// USER_CONFIRM → sets confirmedAt, keeps status COMPLETED (keepStatus: true)
// DISPUTE → sets status DISPUTED + disputedAt

const RENTAL_TRANSITIONS: TransitionRule[] = [
  { from: ['REQUESTED'], to: 'ACCEPTED',  actor: 'provider', notifyUser: 'rental_accepted' },
  { from: ['REQUESTED'], to: 'DECLINED',  actor: 'provider', notifyUser: 'rental_declined' },
  { from: ['REQUESTED'], to: 'COUNTERED', actor: 'provider', notifyUser: 'rental_countered' },
  { from: ['COUNTERED'], to: 'ACCEPTED',  actor: 'user',     notifyProvider: 'rental_accepted' },
  // Renter may cancel only REQUESTED or COUNTERED (not ACCEPTED)
  { from: ['REQUESTED', 'COUNTERED'], to: 'CANCELLED', actor: 'user', notifyProvider: 'rental_cancelled' },
  { from: ['ACCEPTED'],  to: 'COMPLETED', actor: 'provider', sets: { completedAt: 'now' }, notifyUser: 'rental_completed' },
];

const APPOINTMENT_TRANSITIONS: TransitionRule[] = [
  { from: ['REQUESTED'],           to: 'CONFIRMED',           actor: 'provider', notifyUser: 'appointment_confirmed' },
  { from: ['REQUESTED'],           to: 'DECLINED',            actor: 'provider', notifyUser: 'appointment_declined' },
  { from: ['REQUESTED'],           to: 'RESCHEDULE_PROPOSED', actor: 'provider', notifyUser: 'appointment_reschedule' },
  { from: ['RESCHEDULE_PROPOSED'], to: 'CONFIRMED',           actor: 'user',     notifyProvider: 'appointment_confirmed' },
  { from: ['REQUESTED', 'CONFIRMED', 'RESCHEDULE_PROPOSED'], to: 'CANCELLED', actor: 'user',     notifyProvider: 'appointment_cancelled' },
  { from: ['REQUESTED', 'CONFIRMED', 'RESCHEDULE_PROPOSED'], to: 'CANCELLED', actor: 'provider', notifyUser: 'appointment_cancelled' },
  { from: ['CONFIRMED'], to: 'COMPLETED', actor: 'provider', sets: { completedAt: 'now' }, notifyUser: 'appointment_completed' },
  { from: ['CONFIRMED'], to: 'NO_SHOW',   actor: 'provider', notifyUser: 'appointment_no_show' },
  // USER_CONFIRM: sets confirmedAt, status stays COMPLETED
  { from: ['COMPLETED'], to: 'USER_CONFIRM', actor: 'user', sets: { confirmedAt: 'now' }, keepStatus: true },
  // DISPUTE: sets status DISPUTED + disputedAt
  { from: ['COMPLETED'], to: 'DISPUTED',  actor: 'user', sets: { disputedAt: 'now' } },
];

const INQUIRY_TRANSITIONS: TransitionRule[] = [
  { from: ['SENT'],           to: 'CONFIRMED_STAY', actor: 'provider', sets: { confirmedAt: 'now' }, notifyUser: 'stay_confirmed' },
  { from: ['CONFIRMED_STAY'], to: 'DISPUTED',       actor: 'user',     sets: { disputedAt: 'now' }, notifyProvider: 'stay_disputed' },
  { from: ['SENT'],           to: 'CANCELLED',      actor: 'user' },
];

function getTable(kind: string): TransitionRule[] {
  if (kind === 'RENTAL') return RENTAL_TRANSITIONS;
  if (kind === 'APPOINTMENT') return APPOINTMENT_TRANSITIONS;
  if (kind === 'INQUIRY') return INQUIRY_TRANSITIONS;
  return [];
}

// ─── Main transition function ─────────────────────────────────────────────────
// Uses updateMany with {id, status: from} as atomic optimistic lock.

export async function transition(
  bookingId: string,
  action: string,
  actorId: string,
  ctx?: Record<string, unknown>,
): Promise<{ from: string; to: string }> {
  const booking = await db.booking.findUnique({ where: { id: bookingId } });
  if (!booking) throw E.notFound('NOT_FOUND');

  // Determine actor role — non-participants get 404
  let actorRole: ActorRole;
  if (booking.providerId === actorId) {
    actorRole = 'provider';
  } else if (booking.userId === actorId) {
    actorRole = 'user';
  } else {
    throw E.notFound('NOT_FOUND');
  }

  const table = getTable(booking.kind);

  // State/actor validation FIRST — before any time checks
  const rule = table.find(
    (r) => r.to === action && r.from.includes(booking.status) && (r.actor === 'any' || r.actor === actorRole),
  );

  if (!rule) {
    const wrongActor = table.find((r) => r.to === action && r.from.includes(booking.status));
    if (wrongActor) throw E.forbidden('WRONG_ACTOR');
    throw E.conflict('INVALID_TRANSITION');
  }

  const now = new Date();
  const sets: Record<string, unknown> = { updatedAt: now };

  if (rule.keepStatus) {
    // Don't change status (USER_CONFIRM keeps COMPLETED)
  } else {
    sets.status = action;
  }

  if (rule.sets) {
    for (const [k, v] of Object.entries(rule.sets)) {
      sets[k] = v === 'now' ? now : v;
    }
  }
  if (ctx) {
    for (const [k, v] of Object.entries(ctx)) {
      sets[k] = v;
    }
  }

  // Atomic optimistic lock: updateMany where {id, status: from}
  const result = await db.booking.updateMany({
    where: { id: bookingId, status: booking.status },
    data: sets as never,
  });

  if (result.count === 0) throw E.conflict('INVALID_TRANSITION');

  const details = booking.details as Record<string, unknown>;
  const title = (details.termsSnapshot as Record<string, unknown> | undefined)?.title as string ?? '';

  if (rule.notifyUser && booking.userId) {
    notify(booking.userId, rule.notifyUser, { title }, {
      dedupeKey: `${rule.notifyUser}:${bookingId}:${action}`,
      data: { bookingId },
    }).catch(() => {});
  }
  if (rule.notifyProvider) {
    notify(booking.providerId, rule.notifyProvider, { title }, {
      dedupeKey: `${rule.notifyProvider}:${bookingId}:${action}`,
      data: { bookingId },
    }).catch(() => {});
  }

  // Proper hash-chained audit log
  audit.log({
    actor: { type: 'USER', id: actorId },
    action: `booking.${action.toLowerCase()}`,
    entity: 'Booking',
    entityId: bookingId,
    before: { status: booking.status },
    after: { status: action },
  }).catch(() => {});

  return { from: booking.status, to: action };
}
