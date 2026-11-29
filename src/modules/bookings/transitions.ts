import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { notify } from '../../shared/notify';

// ─── Transition tables ────────────────────────────────────────────────────────

type ActorRole = 'provider' | 'user';

interface TransitionRule {
  from: string[];
  to: string;
  actor: ActorRole | 'any';
  sets?: Record<string, unknown>;
  notifyProvider?: string;
  notifyUser?: string;
}

const RENTAL_TRANSITIONS: TransitionRule[] = [
  { from: ['REQUESTED'], to: 'ACCEPTED',  actor: 'provider', notifyUser: 'rental_accepted' },
  { from: ['REQUESTED'], to: 'DECLINED',  actor: 'provider', notifyUser: 'rental_declined' },
  { from: ['REQUESTED'], to: 'COUNTERED', actor: 'provider', notifyUser: 'rental_countered' },
  { from: ['COUNTERED'], to: 'ACCEPTED',  actor: 'user',     notifyProvider: 'rental_accepted' },
  { from: ['REQUESTED', 'COUNTERED'], to: 'CANCELLED', actor: 'user', notifyProvider: 'rental_cancelled' },
  { from: ['ACCEPTED'],  to: 'CANCELLED', actor: 'any',      notifyProvider: 'rental_cancelled', notifyUser: 'rental_cancelled' },
  { from: ['ACCEPTED'],  to: 'COMPLETED', actor: 'provider', sets: { completedAt: 'now' }, notifyUser: 'rental_completed' },
];

const APPOINTMENT_TRANSITIONS: TransitionRule[] = [
  { from: ['REQUESTED'],           to: 'CONFIRMED',           actor: 'provider', notifyUser: 'appointment_confirmed' },
  { from: ['REQUESTED'],           to: 'DECLINED',            actor: 'provider', notifyUser: 'appointment_declined' },
  { from: ['REQUESTED'],           to: 'RESCHEDULE_PROPOSED', actor: 'provider', notifyUser: 'appointment_reschedule' },
  { from: ['RESCHEDULE_PROPOSED'], to: 'CONFIRMED',           actor: 'user',     notifyProvider: 'appointment_confirmed' },
  { from: ['REQUESTED', 'CONFIRMED', 'RESCHEDULE_PROPOSED'], to: 'CANCELLED', actor: 'user', notifyProvider: 'appointment_cancelled' },
  { from: ['REQUESTED', 'CONFIRMED', 'RESCHEDULE_PROPOSED'], to: 'CANCELLED', actor: 'provider', notifyUser: 'appointment_cancelled' },
  { from: ['CONFIRMED'], to: 'COMPLETED', actor: 'provider', sets: { completedAt: 'now' }, notifyUser: 'appointment_completed' },
  { from: ['CONFIRMED'], to: 'NO_SHOW',   actor: 'provider', notifyUser: 'appointment_no_show' },
  { from: ['COMPLETED'], to: 'CONFIRMED_STAY', actor: 'user', sets: { confirmedAt: 'now' } },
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
  // action is the target status
  const rule = table.find(
    (r) => r.to === action && r.from.includes(booking.status) && (r.actor === 'any' || r.actor === actorRole),
  );

  if (!rule) {
    // Check if the transition exists but wrong actor
    const wrongActor = table.find((r) => r.to === action && r.from.includes(booking.status));
    if (wrongActor) throw E.forbidden('WRONG_ACTOR');
    throw E.conflict('INVALID_TRANSITION');
  }

  const now = new Date();
  const sets: Record<string, unknown> = { status: action, updatedAt: now };
  if (rule.sets) {
    for (const [k, v] of Object.entries(rule.sets)) {
      sets[k] = v === 'now' ? now : v;
    }
  }
  // Merge ctx overrides (e.g. counter details)
  if (ctx) {
    for (const [k, v] of Object.entries(ctx)) {
      sets[k] = v;
    }
  }

  await db.booking.update({ where: { id: bookingId }, data: sets as never });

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

  // AuditLog
  db.auditLog.create({
    data: {
      actorType: 'USER', actorId,
      action: `booking.${action.toLowerCase()}`,
      entity: 'Booking', entityId: bookingId,
      before: { status: booking.status } as never,
      after: { status: action } as never,
      prevHash: '', hash: '',
    },
  }).catch(() => {});

  return { from: booking.status, to: action };
}
