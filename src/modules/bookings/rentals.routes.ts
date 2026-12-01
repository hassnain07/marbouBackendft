import { Router } from 'express';
import { z } from 'zod';
import { defineRoute } from '../../shared/route';
import * as svc from './rentals';

export const rentalsRouter = Router();

defineRoute({
  router: rentalsRouter, method: 'post', path: '/listings/:id/rental-requests',
  summary: 'Create rental request', tag: 'Rentals', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    startDate: z.string(),
    endDate: z.string(),
    withDriver: z.boolean().optional(),
    pickupPreference: z.string().max(200).optional(),
    notes: z.string().max(1000).optional(),
  }),
  handler: async ({ params, body, user }) =>
    svc.createRentalRequest(user!.id, params.id, body),
});

defineRoute({
  router: rentalsRouter, method: 'get', path: '/me/rental-requests',
  summary: 'List my rental requests', tag: 'Rentals', auth: 'user',
  query: z.object({
    role: z.enum(['renter', 'owner']).default('renter'),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  }),
  handler: async ({ query, user }) =>
    svc.listRentalRequests(user!.id, query.role, query.cursor, query.limit),
});

defineRoute({
  router: rentalsRouter, method: 'get', path: '/rental-requests/:id',
  summary: 'Get rental request', tag: 'Rentals', auth: 'user',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, user }) =>
    svc.getRentalRequest(params.id, user!.id),
});

defineRoute({
  router: rentalsRouter, method: 'patch', path: '/rental-requests/:id',
  summary: 'Update rental request', tag: 'Rentals', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    action: z.enum(['ACCEPT', 'DECLINE', 'COUNTER', 'CANCEL', 'COMPLETE',
      // aliases (internal status names)
      'ACCEPTED', 'DECLINED', 'COUNTERED', 'CANCELLED', 'COMPLETED']),
    counter: z.record(z.unknown()).optional(),
  }),
  handler: async ({ params, body, user }) => {
    const actionMap: Record<string, string> = {
      ACCEPT: 'ACCEPTED', DECLINE: 'DECLINED', COUNTER: 'COUNTERED', CANCEL: 'CANCELLED', COMPLETE: 'COMPLETED',
    };
    const mapped = actionMap[body.action] ?? body.action;
    return svc.patchRentalRequest(params.id, user!.id, mapped, body.counter);
  },
});
