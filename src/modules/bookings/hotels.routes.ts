import { Router } from 'express';
import { z } from 'zod';
import { defineRoute } from '../../shared/route';
import { requireFlag } from '../../shared/settings';
import * as svc from './hotels';

export const hotelsRouter = Router();

defineRoute({
  router: hotelsRouter, method: 'post', path: '/listings/:id/inquiries',
  summary: 'Create hotel inquiry', tag: 'Hotels', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    checkIn: z.string(),
    checkOut: z.string(),
    guests: z.number().int().min(1),
    message: z.string().max(1000).optional(),
  }),
  handler: async ({ params, body, user }) =>
    svc.createInquiry(user!.id, params.id, body),
});

defineRoute({
  router: hotelsRouter, method: 'get', path: '/me/inquiries',
  summary: 'List my inquiries', tag: 'Hotels', auth: 'user',
  query: z.object({
    role: z.enum(['guest', 'host']).default('guest'),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  }),
  handler: async ({ query, user }) =>
    svc.listInquiries(user!.id, query.role, query.cursor, query.limit),
});

defineRoute({
  router: hotelsRouter, method: 'get', path: '/inquiries/:id',
  summary: 'Get inquiry', tag: 'Hotels', auth: 'user',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, user }) => svc.getInquiry(params.id, user!.id),
});

defineRoute({
  router: hotelsRouter, method: 'patch', path: '/inquiries/:id',
  summary: 'Update inquiry', tag: 'Hotels', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ action: z.enum(['CONFIRM_STAY', 'CONFIRMED_STAY', 'DISPUTE', 'DISPUTED', 'CANCEL', 'CANCELLED']) }),
  handler: async ({ params, body, user }) => {
    const actionMap: Record<string, string> = { CONFIRM_STAY: 'CONFIRMED_STAY', DISPUTE: 'DISPUTED', CANCEL: 'CANCELLED' };
    const action = actionMap[body.action] ?? body.action;
    return svc.patchInquiry(params.id, user!.id, action);
  },
});

defineRoute({
  router: hotelsRouter, method: 'get', path: '/listings/:id/availability',
  summary: 'Get listing availability', tag: 'Hotels', auth: 'public',
  params: z.object({ id: z.string().uuid() }),
  query: z.object({ from: z.string(), to: z.string() }),
  handler: async ({ params, query }) =>
    svc.getAvailability(params.id, query.from, query.to),
});

defineRoute({
  router: hotelsRouter, method: 'put', path: '/listings/:id/availability',
  summary: 'Set listing availability blocks', tag: 'Hotels', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    blocks: z.array(z.object({ from: z.string(), to: z.string(), note: z.string().max(200).optional() })).max(100),
  }),
  handler: async ({ params, body, user }) =>
    svc.putAvailability(params.id, user!.id, body.blocks),
});

// Dormant reservations endpoint — returns 404 until flag enabled
defineRoute({
  router: hotelsRouter, method: 'post', path: '/listings/:id/reservations',
  summary: 'Create reservation (dormant)', tag: 'Hotels', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({}).passthrough(),
  handler: async () => { await requireFlag('flags.engine.hotelReservations'); },
});
