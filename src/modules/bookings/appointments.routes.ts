import { Router } from 'express';
import { z } from 'zod';
import { defineRoute } from '../../shared/route';
import * as svc from './appointments';

export const appointmentsRouter = Router();

defineRoute({
  router: appointmentsRouter, method: 'put', path: '/me/service-profile',
  summary: 'Update service profile', tag: 'Appointments', auth: 'verified',
  body: z.object({
    name: z.string().min(1).max(100),
    services: z.array(z.object({ key: z.string(), nameEn: z.string(), nameAr: z.string(), rate: z.number().optional() })).optional(),
    workingHours: z.record(z.array(z.tuple([z.string(), z.string()]))).optional(),
    slotMinutes: z.number().int().min(15).max(240).optional(),
    capacityPerSlot: z.number().int().min(1).optional(),
    timezone: z.string().optional(),
    isActive: z.boolean().optional(),
  }),
  handler: async ({ body, user }) => svc.putServiceProfile(user!.id, body as Record<string, unknown>),
});

defineRoute({
  router: appointmentsRouter, method: 'get', path: '/me/service-profile',
  summary: 'Get my service profile', tag: 'Appointments', auth: 'user',
  handler: async ({ user }) => svc.getServiceProfile(user!.id),
});

defineRoute({
  router: appointmentsRouter, method: 'get', path: '/providers/:id',
  summary: 'Get public provider profile', tag: 'Appointments', auth: 'public',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params }) => svc.getPublicProvider(params.id),
});

defineRoute({
  router: appointmentsRouter, method: 'get', path: '/providers/:id/slots',
  summary: 'Get available slots', tag: 'Appointments', auth: 'public',
  params: z.object({ id: z.string().uuid() }),
  query: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
  handler: async ({ params, query }) => {
    const { E } = await import('../../shared/errors');
    // Validate date window in the provider's timezone
    const provider = await (await import('../../shared/db')).db.user.findUnique({
      where: { id: params.id }, select: { serviceProfile: true },
    });
    const tz = (provider?.serviceProfile as Record<string, unknown> | null)?.timezone as string ?? 'Africa/Khartoum';

    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
    const maxDate = new Date(Date.now() + 60 * 86400000);
    const maxStr = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(maxDate);

    if (query.date < todayStr || query.date > maxStr) throw E.badRequest('VALIDATION_ERROR');
    return svc.slotsFor(params.id, query.date);
  },
});

defineRoute({
  router: appointmentsRouter, method: 'post', path: '/appointments',
  summary: 'Book appointment', tag: 'Appointments', auth: 'verified',
  body: z.object({
    providerId: z.string().uuid(),
    serviceKey: z.string(),
    startsAt: z.string(),
    vehicleInfo: z.string().max(200).optional(),
    issue: z.string().min(1).max(1000),
    imageMediaIds: z.array(z.string().uuid()).max(5).optional(),
  }),
  handler: async ({ body, user }) => svc.createAppointment(user!.id, body),
});

defineRoute({
  router: appointmentsRouter, method: 'get', path: '/me/appointments',
  summary: 'List my appointments', tag: 'Appointments', auth: 'user',
  query: z.object({
    role: z.enum(['user', 'provider']).default('user'),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  }),
  handler: async ({ query, user }) => svc.listAppointments(user!.id, query.role, query.cursor, query.limit),
});

defineRoute({
  router: appointmentsRouter, method: 'get', path: '/appointments/:id',
  summary: 'Get appointment', tag: 'Appointments', auth: 'user',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, user }) => svc.getAppointment(params.id, user!.id),
});

// Spec action names: CONFIRM, DECLINE, PROPOSE, ACCEPT_PROPOSAL, CANCEL, COMPLETE, NO_SHOW, USER_CONFIRM, DISPUTE
// Also accept the internal status names as aliases for backwards compat
defineRoute({
  router: appointmentsRouter, method: 'patch', path: '/appointments/:id',
  summary: 'Update appointment', tag: 'Appointments', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    action: z.enum([
      // Spec names
      'CONFIRM', 'DECLINE', 'PROPOSE', 'ACCEPT_PROPOSAL', 'CANCEL', 'COMPLETE', 'NO_SHOW', 'USER_CONFIRM', 'DISPUTE',
      // Internal status aliases
      'CONFIRMED', 'DECLINED', 'RESCHEDULE_PROPOSED', 'CANCELLED', 'COMPLETED', 'DISPUTED',
    ]),
    proposedStartsAt: z.string().optional(),
  }),
  handler: async ({ params, body, user }) => {
    const actionMap: Record<string, string> = {
      CONFIRM: 'CONFIRMED',
      DECLINE: 'DECLINED',
      PROPOSE: 'RESCHEDULE_PROPOSED',
      ACCEPT_PROPOSAL: 'CONFIRMED',
      CANCEL: 'CANCELLED',
      COMPLETE: 'COMPLETED',
      NO_SHOW: 'NO_SHOW',
      USER_CONFIRM: 'USER_CONFIRM',
      DISPUTE: 'DISPUTED',
    };
    const mapped = actionMap[body.action] ?? body.action;
    return svc.patchAppointment(params.id, user!.id, mapped, body.proposedStartsAt);
  },
});
