// Review eligibility — used by slice 5 review endpoints

const DISPUTE_WINDOW_MS = 72 * 3600 * 1000;

export function isReviewEligible(booking: {
  kind: string;
  status: string;
  confirmedAt: Date | null;
  completedAt: Date | null;
  disputedAt: Date | null;
}): boolean {
  if (booking.kind === 'INQUIRY') {
    return booking.status === 'CONFIRMED_STAY' && !booking.disputedAt;
  }
  // RENTAL / APPOINTMENT
  if (booking.confirmedAt) return true;
  if (
    booking.completedAt &&
    Date.now() - booking.completedAt.getTime() > DISPUTE_WINDOW_MS &&
    !booking.disputedAt
  ) {
    return true;
  }
  return false;
}
