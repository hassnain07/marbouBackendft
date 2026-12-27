import { createHash } from 'crypto';
import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { audit } from '../../shared/audit';
import { notify } from '../../shared/notify';
import { storage } from '../../shared/storage';
import { settings } from '../../shared/settings';
import { paginate, decodeCursor } from '../../shared/pagination';
import { PURPOSE_HANDLERS } from './handlers';

/** Push a fraud flag onto a payment row at most once (idempotent, no duplicates). */
async function _pushFlag(paymentId: string, flag: string): Promise<void> {
  const row = await db.payment.findUnique({ where: { id: paymentId }, select: { flags: true } });
  if (!row || row.flags.includes(flag)) return;
  await db.payment.updateMany({ where: { id: paymentId }, data: { flags: { push: flag } } });
}

export async function submitPayment(userId: string, input: {
  purpose: string;
  amount: number;
  currency: string;
  reference: string;
  receiptMediaId?: string;
  refId?: string;
}) {
  // Purpose must be a registered handler
  if (!Object.hasOwn(PURPOSE_HANDLERS, input.purpose)) throw E.badRequest('VALIDATION_ERROR');
  if (input.amount <= 0) throw E.badRequest('VALIDATION_ERROR');
  if (!['SDG', 'USD'].includes(input.currency)) throw E.badRequest('VALIDATION_ERROR');
  const reference = input.reference.trim();
  if (reference.length < 4 || reference.length > 64) throw E.badRequest('VALIDATION_ERROR');

  // Idempotent retry FIRST — a replay of an existing payment must never hit the daily limit
  const existing = await db.payment.findFirst({ where: { userId, reference } });
  if (existing) return _safePaymentDto(existing);

  // Rolling 24-hour window for the 10-per-day submit limit
  const dayAgo = new Date(Date.now() - 24 * 3600000);
  const todayCount = await db.payment.count({ where: { userId, createdAt: { gte: dayAgo } } });
  if (todayCount >= 10) throw E.tooMany('RATE_LIMITED');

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

  // Flag duplicate reference (any user) — push at most once per row
  const dupRef = await db.payment.findFirst({ where: { reference, id: { not: payment.id } } });
  if (dupRef) {
    await _pushFlag(payment.id, 'DUP_REF');
    await _pushFlag(dupRef.id, 'DUP_REF');
  }

  // Flag duplicate receipt hash — push at most once per row
  if (receiptHash) {
    const dupReceipt = await db.payment.findFirst({ where: { receiptHash, id: { not: payment.id } } });
    if (dupReceipt) {
      await _pushFlag(payment.id, 'DUP_RECEIPT');
      await _pushFlag(dupReceipt.id, 'DUP_RECEIPT');
    }
  }

  return _safePaymentDto(await db.payment.findUnique({ where: { id: payment.id } }) ?? payment);
}

export function _safePaymentDto(p: { id: string; purpose: string; amount: unknown; currency: string; reference: string; state: string; invoiceNo: number | null; createdAt: Date; [k: string]: unknown }) {
  return { id: p.id, purpose: p.purpose, amount: p.amount, currency: p.currency, reference: p.reference, state: p.state, invoiceNo: p.invoiceNo, createdAt: p.createdAt };
}

export async function getMyPayments(userId: string, cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const payments = await db.payment.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    skip: offset,
    take: limit + 1,
    select: { id: true, purpose: true, amount: true, currency: true, reference: true, state: true, invoiceNo: true, createdAt: true },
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
  if (!Object.hasOwn(PURPOSE_HANDLERS, payment.purpose)) throw E.badRequest('VALIDATION_ERROR');

  let invNo!: number;
  try {
    await db.$transaction(async (tx) => {
      const updated = await tx.payment.updateMany({
        where: { id: paymentId, state: 'PENDING' },
        data: { state: 'APPROVED', decidedBy: adminId, decidedAt: new Date() },
      });
      if (updated.count === 0) throw E.conflict('INVALID_STATE');
      // Run the purpose handler BEFORE consuming the invoice sequence — a failing
      // handler must roll back without burning an invoice number.
      await PURPOSE_HANDLERS[payment.purpose].onApproved(paymentId, tx);
      // Allocate invoice number inside the transaction only once the handler passed
      const invoiceNo = await tx.$queryRaw<[{ nextval: bigint }]>`SELECT nextval('payment_invoice_seq')`;
      invNo = Number(invoiceNo[0].nextval);
      await tx.payment.update({ where: { id: paymentId }, data: { invoiceNo: invNo } });
    });
  } catch (e: unknown) {
    const err = e as { status?: number; code?: string };
    if (err?.status === 409 || err?.code === 'INVALID_STATE') throw E.conflict('INVALID_STATE');
    throw e;
  }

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

  const { csvRow } = await import('../../shared/csv');
  const header = ['id', 'userId', 'purpose', 'amount', 'currency', 'reference', 'state', 'flags', 'invoiceNo', 'createdAt'];
  const rows = payments.map((p) => csvRow([
    p.id, p.userId, p.purpose, p.amount, p.currency, p.reference, p.state,
    p.flags.join('|'), p.invoiceNo ?? '', p.createdAt.toISOString(),
  ]));

  return [header.join(','), ...rows].join('\n');
}
