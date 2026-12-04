import { createHash } from 'crypto';
import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { audit } from '../../shared/audit';
import { notify } from '../../shared/notify';
import { storage } from '../../shared/storage';
import { paginate, decodeCursor } from '../../shared/pagination';
import { PURPOSE_HANDLERS } from './handlers';

export async function submitPayment(userId: string, input: {
  purpose: string;
  amount: number;
  currency: string;
  reference: string;
  receiptMediaId?: string;
  refId?: string;
}) {
  if (!PURPOSE_HANDLERS[input.purpose]) throw E.badRequest('VALIDATION_ERROR');
  if (input.amount <= 0) throw E.badRequest('VALIDATION_ERROR');
  if (!['SDG', 'USD'].includes(input.currency)) throw E.badRequest('VALIDATION_ERROR');
  const reference = input.reference.trim();
  if (reference.length < 4 || reference.length > 64) throw E.badRequest('VALIDATION_ERROR');

  // Daily limit: 10 per user
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const todayCount = await db.payment.count({ where: { userId, createdAt: { gte: today } } });
  if (todayCount >= 10) throw E.tooMany('RATE_LIMITED');

  // Idempotent retry
  const existing = await db.payment.findFirst({ where: { userId, reference } });
  if (existing) return existing;

  // Receipt hash
  let receiptHash: string | undefined;
  if (input.receiptMediaId) {
    const asset = await db.mediaAsset.findUnique({ where: { id: input.receiptMediaId } });
    if (!asset || asset.ownerId !== userId) throw E.badRequest('MEDIA_NOT_OWNED');
    const buf = storage.readFile(asset.key, asset.isPrivate);
    if (buf) receiptHash = createHash('sha256').update(buf).digest('hex');
  }

  const payment = await db.payment.create({
    data: {
      userId,
      purpose: input.purpose,
      amount: input.amount,
      currency: input.currency,
      reference,
      receiptMediaId: input.receiptMediaId,
      receiptHash,
      refId: input.refId,
      state: 'PENDING',
    },
  });

  // Flag duplicate reference (any user)
  const dupRef = await db.payment.findFirst({ where: { reference, id: { not: payment.id } } });
  if (dupRef) {
    await db.payment.updateMany({ where: { id: { in: [payment.id, dupRef.id] } }, data: { flags: { push: 'DUP_REF' } } });
  }

  // Flag duplicate receipt hash
  if (receiptHash) {
    const dupReceipt = await db.payment.findFirst({ where: { receiptHash, id: { not: payment.id } } });
    if (dupReceipt) {
      await db.payment.updateMany({ where: { id: { in: [payment.id, dupReceipt.id] } }, data: { flags: { push: 'DUP_RECEIPT' } } });
    }
  }

  return payment;
}

export async function getMyPayments(userId: string, cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const payments = await db.payment.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    skip: offset,
    take: limit + 1,
    select: { id: true, purpose: true, amount: true, currency: true, reference: true, state: true, invoiceNo: true, createdAt: true, flags: true },
  });
  return paginate(payments, limit, offset);
}

export async function getInvoice(paymentId: string, userId: string) {
  const payment = await db.payment.findUnique({ where: { id: paymentId } });
  if (!payment || payment.userId !== userId || payment.state !== 'APPROVED' || !payment.invoiceNo) throw E.notFound();
  const user = await db.user.findUnique({ where: { id: userId }, select: { fullName: true } });
  return {
    number: `INV-${String(payment.invoiceNo).padStart(6, '0')}`,
    issuedAt: payment.decidedAt,
    buyer: { name: user?.fullName ?? '' },
    purpose: payment.purpose,
    amount: payment.amount,
    currency: payment.currency,
    reference: payment.reference,
  };
}

// ─── Admin ────────────────────────────────────────────────────────────────────

export async function adminGetPayments(query: {
  state?: string; purpose?: string; flagged?: boolean; q?: string;
  cursor?: string; limit?: number;
}) {
  const offset = query.cursor ? decodeCursor(query.cursor).o : 0;
  const limit = Math.min(query.limit ?? 20, 50);
  const where: Record<string, unknown> = {};
  if (query.state) where.state = query.state;
  if (query.purpose) where.purpose = query.purpose;
  if (query.flagged) where.flags = { isEmpty: false };
  if (query.q) {
    where.OR = [{ reference: { contains: query.q } }, { userId: query.q }];
  }
  const payments = await db.payment.findMany({
    where: where as never,
    orderBy: { createdAt: 'desc' },
    skip: offset,
    take: limit + 1,
    select: { id: true, userId: true, purpose: true, amount: true, currency: true, reference: true, state: true, flags: true, createdAt: true },
  });
  return paginate(payments, limit, offset);
}

export async function adminGetPayment(paymentId: string) {
  const payment = await db.payment.findUnique({ where: { id: paymentId } });
  if (!payment) throw E.notFound();
  const user = await db.user.findUnique({ where: { id: payment.userId }, select: { id: true, fullName: true, email: true, fraudScore: true } });
  let receiptUrl: string | null = null;
  if (payment.receiptMediaId) {
    receiptUrl = storage.signedUrl(payment.receiptMediaId);
  }
  return { ...payment, user, receiptUrl };
}

export async function adminApprovePayment(paymentId: string, adminId: string) {
  const payment = await db.payment.findUnique({ where: { id: paymentId } });
  if (!payment || payment.state !== 'PENDING') throw E.conflict('INVALID_STATE');

  const invoiceNo = await db.$queryRaw<[{ nextval: bigint }]>`SELECT nextval('payment_invoice_seq')`;
  const invNo = Number(invoiceNo[0].nextval);

  await db.$transaction(async (tx) => {
    const updated = await tx.payment.updateMany({
      where: { id: paymentId, state: 'PENDING' },
      data: { state: 'APPROVED', decidedBy: adminId, decidedAt: new Date(), invoiceNo: invNo },
    });
    if (updated.count === 0) throw E.conflict('INVALID_STATE');
    await PURPOSE_HANDLERS[payment.purpose].onApproved(paymentId, tx);
  });

  await notify(payment.userId, 'payment_approved', { purpose: payment.purpose }, {
    dedupeKey: `pa:${paymentId}`,
    data: { paymentId, invoiceNo: invNo },
  });

  await audit.log({
    actor: { type: 'ADMIN', id: adminId },
    action: 'PAYMENT_APPROVED',
    entity: 'Payment',
    entityId: paymentId,
    before: { state: 'PENDING' },
    after: { state: 'APPROVED', invoiceNo: invNo },
  });

  return { ok: true, invoiceNo: invNo };
}

export async function adminRejectPayment(paymentId: string, adminId: string, input: { reason: string; note?: string }) {
  const VALID_REASONS = ['ILLEGIBLE', 'INCORRECT_AMOUNT', 'DUPLICATE_REFERENCE', 'OTHER'];
  if (!VALID_REASONS.includes(input.reason)) throw E.badRequest('VALIDATION_ERROR');

  const updated = await db.payment.updateMany({
    where: { id: paymentId, state: 'PENDING' },
    data: { state: 'REJECTED', reason: input.reason, note: input.note, decidedBy: adminId, decidedAt: new Date() },
  });
  if (updated.count === 0) throw E.conflict('INVALID_STATE');

  const payment = await db.payment.findUnique({ where: { id: paymentId } });
  if (payment) {
    await notify(payment.userId, 'payment_rejected', { reason: input.reason }, {
      dedupeKey: `pr:${paymentId}`,
      data: { paymentId, reason: input.reason },
    });
  }

  await audit.log({
    actor: { type: 'ADMIN', id: adminId },
    action: 'PAYMENT_REJECTED',
    entity: 'Payment',
    entityId: paymentId,
    before: { state: 'PENDING' },
    after: { state: 'REJECTED', reason: input.reason },
  });

  return { ok: true };
}

export async function adminGetPaymentsCsv(query: { state?: string; purpose?: string }): Promise<string> {
  const where: Record<string, unknown> = {};
  if (query.state) where.state = query.state;
  if (query.purpose) where.purpose = query.purpose;
  const payments = await db.payment.findMany({ where: where as never, orderBy: { createdAt: 'desc' }, take: 5000 });

  const escape = (v: unknown) => {
    const s = String(v ?? '');
    if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };

  const header = ['id', 'userId', 'purpose', 'amount', 'currency', 'reference', 'state', 'flags', 'invoiceNo', 'createdAt'];
  const rows = payments.map((p) => [
    p.id, p.userId, p.purpose, p.amount, p.currency, p.reference, p.state,
    p.flags.join('|'), p.invoiceNo ?? '', p.createdAt.toISOString(),
  ].map(escape).join(','));

  return [header.join(','), ...rows].join('\n');
}
