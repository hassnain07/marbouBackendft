import { Router } from 'express';
import { z } from 'zod';
import { defineRoute } from '../../shared/route';
import { E } from '../../shared/errors';
import * as svc from './service';

export const accountRouter = Router();

// ─── Export ───────────────────────────────────────────────────────────────────

// POST /me/export — re-auth with password, or a fresh email code for social-only accounts
defineRoute({
  router: accountRouter, method: 'post', path: '/me/export',
  summary: 'Export user data', tag: 'Account', auth: 'user', limit: 'strict',
  body: z.object({ password: z.string().min(1).optional(), code: z.string().length(6).optional() }),
  handler: async ({ body, user, res }) => {
    if (!body.password && !body.code) throw E.badRequest('VALIDATION_ERROR');
    await svc.exportUserData(user!.id, res, body);
    return null;
  },
});

// ─── Deletion ─────────────────────────────────────────────────────────────────

defineRoute({
  router: accountRouter, method: 'post', path: '/me/deletion/request',
  summary: 'Request account deletion (sends OTP)', tag: 'Account', auth: 'verified', limit: 'strict',
  body: z.object({ password: z.string().min(1).optional(), code: z.string().length(6).optional() }),
  handler: async ({ body, user }) => {
    if (!body.password && !body.code) throw E.badRequest('VALIDATION_ERROR');
    await svc.requestDeletion(user!.id, body);
    return { ok: true };
  },
});

defineRoute({
  router: accountRouter, method: 'post', path: '/me/deletion/confirm',
  summary: 'Confirm account deletion with OTP code', tag: 'Account', auth: 'verified', limit: 'strict',
  body: z.object({ code: z.string().length(6) }),
  handler: async ({ body, user }) => { await svc.confirmDeletion(user!.id, body.code); return { ok: true }; },
});

defineRoute({
  router: accountRouter, method: 'delete', path: '/me/deletion',
  summary: 'Cancel deletion request', tag: 'Account', auth: 'user',
  handler: async ({ user }) => { await svc.cancelDeletion(user!.id); return { ok: true }; },
});

defineRoute({
  router: accountRouter, method: 'post', path: '/me/deactivate',
  summary: 'Deactivate account', tag: 'Account', auth: 'verified',
  handler: async ({ user }) => { await svc.deactivateAccount(user!.id); return { ok: true }; },
});

// ─── Public deletion (no enumeration) ────────────────────────────────────────

defineRoute({
  router: accountRouter, method: 'post', path: '/public/account-deletion',
  summary: 'Request account deletion (public)', tag: 'Account', auth: 'public', limit: 'strict',
  body: z.object({ email: z.string().email() }),
  handler: async ({ body }) => { await svc.publicRequestDeletion(body.email); return { ok: true }; },
});

defineRoute({
  router: accountRouter, method: 'post', path: '/public/account-deletion/confirm',
  summary: 'Confirm account deletion (public)', tag: 'Account', auth: 'public', limit: 'strict',
  body: z.object({ email: z.string().email(), code: z.string().min(6).max(6) }),
  handler: async ({ body }) => { await svc.publicConfirmDeletion(body.email, body.code); return { ok: true }; },
});
