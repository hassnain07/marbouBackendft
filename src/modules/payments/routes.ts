import { Router } from 'express';
import { z } from 'zod';
import { defineRoute } from '../../shared/route';
import * as svc from './service';

export const paymentsRouter = Router();

// ─── User endpoints (flag-gated) ──────────────────────────────────────────────

defineRoute({
  router: paymentsRouter, method: 'post', path: '/payments/bankak',
  summary: 'Submit Bankak payment', tag: 'Payments', auth: 'verified',
  flag: 'flags.bankak.userFlow',
  body: z.object({
    purpose: z.string().min(1),
    amount: z.number().positive(),
    currency: z.enum(['SDG', 'USD']),
    reference: z.string().min(4).max(64),
    receiptMediaId: z.string().uuid().optional(),
    refId: z.string().optional(),
  }),
  handler: async ({ body, user }) => svc.submitPayment(user!.id, body),
});

defineRoute({
  router: paymentsRouter, method: 'get', path: '/me/payments',
  summary: 'My payments', tag: 'Payments', auth: 'verified',
  flag: 'flags.bankak.userFlow',
  query: z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ query, user }) => svc.getMyPayments(user!.id, query.cursor, query.limit),
});

defineRoute({
  router: paymentsRouter, method: 'get', path: '/payments/:id/invoice',
  summary: 'Get payment invoice', tag: 'Payments', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, user }) => svc.getInvoice(params.id, user!.id),
});

// ─── Admin endpoints ──────────────────────────────────────────────────────────

defineRoute({
  router: paymentsRouter, method: 'get', path: '/admin/payments',
  summary: 'Admin list payments', tag: 'Admin', auth: 'admin', perm: 'payments.read',
  query: z.object({
    state: z.string().optional(),
    purpose: z.string().optional(),
    // Parse the flagged param as a REAL boolean — 'false'/'0' must not mean true
    flagged: z.enum(['true', 'false', '1', '0']).optional().transform((v) => v === 'true' || v === '1'),
    q: z.string().optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  }),
  handler: async ({ query }) => svc.adminGetPayments(query),
});

defineRoute({
  router: paymentsRouter, method: 'get', path: '/admin/payments/:id',
  summary: 'Admin get payment', tag: 'Admin', auth: 'admin', perm: 'payments.read',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params }) => svc.adminGetPayment(params.id),
});

defineRoute({
  router: paymentsRouter, method: 'post', path: '/admin/payments/:id/approve',
  summary: 'Admin approve payment', tag: 'Admin', auth: 'admin', perm: 'payments.decide',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, admin }) => svc.adminApprovePayment(params.id, admin!.id),
});

defineRoute({
  router: paymentsRouter, method: 'post', path: '/admin/payments/:id/reject',
  summary: 'Admin reject payment', tag: 'Admin', auth: 'admin', perm: 'payments.decide',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ reason: z.string().min(1), note: z.string().optional() }),
  handler: async ({ params, body, admin }) => svc.adminRejectPayment(params.id, admin!.id, body),
});

defineRoute({
  router: paymentsRouter, method: 'get', path: '/admin/payments.csv',
  summary: 'Admin payments CSV', tag: 'Admin', auth: 'admin', perm: 'payments.read',
  query: z.object({ state: z.string().optional(), purpose: z.string().optional() }),
  handler: async ({ query, res }) => {
    const csv = await svc.adminGetPaymentsCsv(query);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="payments.csv"');
    res.send(csv);
    return null;
  },
});
