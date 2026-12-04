import { Router } from 'express';
import { z } from 'zod';
import { defineRoute } from '../../shared/route';
import * as svc from './service';

export const accountRouter = Router();

// ─── Export ───────────────────────────────────────────────────────────────────

accountRouter.post('/me/export', async (req, res, next) => {
  try {
    const user = (req as typeof req & { user?: { id: string } }).user;
    if (!user) return res.status(401).json({ error: { code: 'UNAUTHORIZED' } });
    await svc.exportUserData(user.id, res);
  } catch (e) {
    next(e);
  }
});

// ─── Deletion ─────────────────────────────────────────────────────────────────

defineRoute({
  router: accountRouter, method: 'post', path: '/me/deletion/request',
  summary: 'Request account deletion', tag: 'Account', auth: 'verified',
  handler: async ({ user }) => { await svc.requestDeletion(user!.id); return { ok: true }; },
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
