import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { audit } from '../../shared/audit';
import { notify } from '../../shared/notify';

/** Decide a verification request: atomic, final, idempotent on badges, audited, notifying. */
export async function decideVerification(requestId: string, adminId: string, input: {
  decision: 'APPROVE' | 'REJECT';
  reason?: string;
}) {
  if (input.decision === 'REJECT' && !input.reason) throw E.badRequest('VALIDATION_ERROR');

  const req = await db.verificationRequest.findUnique({ where: { id: requestId }, include: { user: true } });
  if (!req) throw E.notFound();
  if (req.status !== 'PENDING') throw E.conflict('INVALID_STATE');

  // Atomic guard — parallel decisions resolve to exactly one winner
  const updated = await db.verificationRequest.updateMany({
    where: { id: requestId, status: 'PENDING' },
    data: { status: input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED', reason: input.reason, decidedBy: adminId, decidedAt: new Date() },
  });
  if (updated.count === 0) throw E.conflict('INVALID_STATE');

  if (input.decision === 'APPROVE') {
    if (req.kind === 'USER') {
      const badges = [...new Set([...req.user.badges, 'VERIFIED'])];
      await db.user.update({ where: { id: req.userId }, data: { badges } });
    } else if (req.kind === 'BUSINESS') {
      await db.businessProfile.updateMany({ where: { ownerId: req.userId }, data: { verifiedAt: new Date() } });
      const badges = [...new Set([...req.user.badges, 'VERIFIED_BUSINESS'])];
      await db.user.update({ where: { id: req.userId }, data: { badges } });
    }
    await notify(req.userId, 'verification_approved', {}, { dedupeKey: `va:${requestId}`, data: { verificationId: requestId } });
  } else {
    await notify(req.userId, 'verification_rejected', { reason: input.reason ?? '' }, { dedupeKey: `vr:${requestId}`, data: { verificationId: requestId } });
  }

  await audit.log({
    actor: { type: 'ADMIN', id: adminId },
    action: `VERIFICATION_${input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED'}`,
    entity: 'VerificationRequest',
    entityId: requestId,
    after: { status: req.status, reason: input.reason },
  });

  return { ok: true };
}
