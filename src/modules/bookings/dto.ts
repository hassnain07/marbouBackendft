import { db } from '../../shared/db';

// ─── Booking DTO ──────────────────────────────────────────────────────────────
// Never exposes phone/email of the other party

export async function bookingDto(bookingId: string, viewerId: string) {
  const b = await db.booking.findUnique({
    where: { id: bookingId },
    include: {
      listing: { select: { id: true, publicSeq: true, title: true } },
      provider: { select: { id: true, fullName: true, avatarUrl: true } },
      user: { select: { id: true, fullName: true, avatarUrl: true } },
    },
  });
  if (!b) return null;
  if (b.providerId !== viewerId && b.userId !== viewerId) return null;

  const counterpart = b.providerId === viewerId ? b.user : b.provider;

  return {
    id: b.id,
    kind: b.kind,
    status: b.status,
    listing: b.listing
      ? { id: b.listing.id, readableId: `MARBOU-${String(b.listing.publicSeq).padStart(5, '0')}`, title: b.listing.title }
      : null,
    counterpart: counterpart
      ? { id: counterpart.id, fullName: counterpart.fullName, avatarUrl: counterpart.avatarUrl }
      : null,
    startsAt: b.startsAt,
    endsAt: b.endsAt,
    details: b.details,
    completedAt: b.completedAt,
    confirmedAt: b.confirmedAt,
    disputedAt: b.disputedAt,
    createdAt: b.createdAt,
  };
}
