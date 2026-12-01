import { Router } from 'express';
import { z } from 'zod';
import { defineRoute } from '../../shared/route';
import * as svc from './service';

export const businessRouter = Router();

// ─── Create business ──────────────────────────────────────────────────────────

defineRoute({
  router: businessRouter, method: 'post', path: '/business',
  summary: 'Create business profile', tag: 'Business', auth: 'verified',
  body: z.object({
    type: z.string().min(1).max(60),
    name: z.string().min(1).max(120),
    description: z.string().max(2000).optional(),
    hours: z.record(z.unknown()).optional(),
    lat: z.number().optional(),
    lng: z.number().optional(),
    cityId: z.string().optional(),
    contacts: z.record(z.unknown()).optional(),
    logoMediaId: z.string().uuid().optional(),
    coverMediaId: z.string().uuid().optional(),
  }),
  handler: async ({ body, user }) => svc.createBusiness(user!.id, body),
});

// ─── Get business ─────────────────────────────────────────────────────────────

defineRoute({
  router: businessRouter, method: 'get', path: '/business/:idOrSlug',
  summary: 'Get business profile', tag: 'Business', auth: 'public',
  params: z.object({ idOrSlug: z.string() }),
  handler: async ({ params }) => svc.getBusiness(params.idOrSlug),
});

// ─── Patch business ───────────────────────────────────────────────────────────

defineRoute({
  router: businessRouter, method: 'patch', path: '/business/:id',
  summary: 'Update business profile', tag: 'Business', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    name: z.string().min(1).max(120).optional(),
    description: z.string().max(2000).optional(),
    hours: z.record(z.unknown()).optional(),
    lat: z.number().optional(),
    lng: z.number().optional(),
    cityId: z.string().optional(),
    contacts: z.record(z.unknown()).optional(),
  }),
  handler: async ({ params, body, user }) =>
    svc.patchBusiness(params.id, user!.id, body as Record<string, unknown>),
});

// ─── Business listings ────────────────────────────────────────────────────────

defineRoute({
  router: businessRouter, method: 'get', path: '/business/:id/listings',
  summary: 'Get business listings', tag: 'Business', auth: 'public',
  params: z.object({ id: z.string().uuid() }),
  query: z.object({
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  }),
  handler: async ({ params, query }) =>
    svc.getBusinessListings(params.id, query.cursor, query.limit),
});

// ─── Staff management ─────────────────────────────────────────────────────────

defineRoute({
  router: businessRouter, method: 'post', path: '/business/:id/staff/invite',
  summary: 'Invite staff member', tag: 'Business', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    email: z.string().email(),
    role: z.enum(['MANAGER', 'EDITOR', 'SUPPORT']),
  }),
  handler: async ({ params, body, user }) =>
    svc.inviteStaff(params.id, user!.id, body.email, body.role),
});

defineRoute({
  router: businessRouter, method: 'post', path: '/business/staff/accept',
  summary: 'Accept staff invite', tag: 'Business', auth: 'verified',
  body: z.object({ token: z.string().min(1) }),
  handler: async ({ body, user }) => svc.acceptInvite(body.token, user!.id),
});

defineRoute({
  router: businessRouter, method: 'get', path: '/business/:id/staff',
  summary: 'List staff', tag: 'Business', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, user }) => svc.listStaff(params.id, user!.id),
});

defineRoute({
  router: businessRouter, method: 'patch', path: '/business/:id/staff/:sid',
  summary: 'Update staff role', tag: 'Business', auth: 'verified',
  params: z.object({ id: z.string().uuid(), sid: z.string().uuid() }),
  body: z.object({ role: z.enum(['MANAGER', 'EDITOR', 'SUPPORT']) }),
  handler: async ({ params, body, user }) =>
    svc.patchStaff(params.id, params.sid, user!.id, body.role),
});

defineRoute({
  router: businessRouter, method: 'delete', path: '/business/:id/staff/:sid',
  summary: 'Remove staff member', tag: 'Business', auth: 'verified',
  params: z.object({ id: z.string().uuid(), sid: z.string().uuid() }),
  handler: async ({ params, user }) =>
    svc.removeStaff(params.id, params.sid, user!.id),
});

// ─── Business inbox ───────────────────────────────────────────────────────────

defineRoute({
  router: businessRouter, method: 'get', path: '/business/:id/threads',
  summary: 'Business inbox', tag: 'Business', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  query: z.object({
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  }),
  handler: async ({ params, query, user }) =>
    svc.getBusinessThreads(params.id, user!.id, query.cursor, query.limit),
});

defineRoute({
  router: businessRouter, method: 'post', path: '/business/:id/threads/:threadId/messages',
  summary: 'Send message as business', tag: 'Business', auth: 'verified',
  params: z.object({ id: z.string().uuid(), threadId: z.string().uuid() }),
  body: z.object({
    body: z.string().min(1).max(2000),
    idempotencyKey: z.string().optional(),
  }),
  handler: async ({ params, body, user }) => {
    const { sendBusinessMessage } = await import('./service');
    return sendBusinessMessage(params.id, params.threadId, user!.id, body.body, body.idempotencyKey);
  },
});

// ─── Analytics ────────────────────────────────────────────────────────────────

defineRoute({
  router: businessRouter, method: 'get', path: '/business/:id/analytics',
  summary: 'Business analytics', tag: 'Business', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  query: z.object({
    from: z.string().optional(),
    to: z.string().optional(),
  }),
  handler: async ({ params, query, user }) => {
    const now = new Date();
    const toDate = query.to ? new Date(query.to + 'T23:59:59.999Z') : now;
    const fromDate = query.from ? new Date(query.from + 'T00:00:00.000Z') : new Date(now.getTime() - 30 * 86400000);
    const diffDays = (toDate.getTime() - fromDate.getTime()) / 86400000;
    if (diffDays > 92) {
      const { E } = await import('../../shared/errors');
      throw E.badRequest('VALIDATION_ERROR');
    }
    return svc.getAnalytics(params.id, user!.id, fromDate, toDate);
  },
});

defineRoute({
  router: businessRouter, method: 'get', path: '/business/:id/analytics.csv',
  summary: 'Business analytics CSV', tag: 'Business', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  query: z.object({ from: z.string().optional(), to: z.string().optional() }),
  handler: async ({ params, query, user, res }) => {
    const now = new Date();
    const toDate = query.to ? new Date(query.to + 'T23:59:59.999Z') : now;
    const fromDate = query.from ? new Date(query.from + 'T00:00:00.000Z') : new Date(now.getTime() - 30 * 86400000);
    const csv = await svc.getAnalyticsCsv(params.id, user!.id, fromDate, toDate);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="analytics.csv"`);
    res.send(csv);
    return null;
  },
});
