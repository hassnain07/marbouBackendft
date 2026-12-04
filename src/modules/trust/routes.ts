import { Router } from 'express';
import { z } from 'zod';
import { defineRoute } from '../../shared/route';
import * as reports from './reports';
import * as mod from './moderation';
import * as reviews from './reviews';

export const trustRouter = Router();

// ─── Reports ──────────────────────────────────────────────────────────────────

defineRoute({
  router: trustRouter, method: 'post', path: '/reports',
  summary: 'Submit a report', tag: 'Trust', auth: 'verified',
  body: z.object({
    targetType: z.enum(['LISTING', 'USER', 'REVIEW', 'THREAD']),
    targetId: z.string().uuid(),
    reason: z.string().min(1).max(200),
    note: z.string().max(1000).optional(),
  }),
  handler: async ({ body, user }) => reports.createReport(user!.id, body),
});

defineRoute({
  router: trustRouter, method: 'get', path: '/me/reports',
  summary: 'My reports', tag: 'Trust', auth: 'verified',
  query: z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ query, user }) => reports.getMyReports(user!.id, query.cursor, query.limit),
});

// ─── Appeals ──────────────────────────────────────────────────────────────────

defineRoute({
  router: trustRouter, method: 'post', path: '/appeals',
  summary: 'Submit an appeal', tag: 'Trust', auth: 'verified',
  body: z.object({ moderationActionId: z.string().uuid(), message: z.string().min(1).max(1000) }),
  handler: async ({ body, user }) => mod.createAppeal(user!.id, body),
});

defineRoute({
  router: trustRouter, method: 'get', path: '/me/appeals',
  summary: 'My appeals', tag: 'Trust', auth: 'verified',
  query: z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ query, user }) => mod.getMyAppeals(user!.id, query.cursor, query.limit),
});

// ─── Reviews ──────────────────────────────────────────────────────────────────

defineRoute({
  router: trustRouter, method: 'post', path: '/reviews',
  summary: 'Create a review', tag: 'Trust', auth: 'verified',
  body: z.object({
    context: z.enum(['CHAT', 'RENTAL', 'APPOINTMENT', 'HOTEL_INQUIRY']),
    contextRef: z.string().uuid(),
    rating: z.number().int().min(1).max(5),
    body: z.string().max(1000).optional(),
  }),
  handler: async ({ body, user }) => reviews.createReview(user!.id, body),
});

defineRoute({
  router: trustRouter, method: 'post', path: '/reviews/:id/reply',
  summary: 'Reply to a review', tag: 'Trust', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ reply: z.string().min(1).max(1000) }),
  handler: async ({ params, body, user }) => reviews.replyToReview(params.id, user!.id, body.reply),
});

defineRoute({
  router: trustRouter, method: 'get', path: '/users/:id/reviews',
  summary: 'Get user reviews', tag: 'Trust', auth: 'public',
  params: z.object({ id: z.string().uuid() }),
  query: z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ params, query }) => reviews.getUserReviews(params.id, query.cursor, query.limit),
});

defineRoute({
  router: trustRouter, method: 'get', path: '/me/reviews',
  summary: 'My reviews', tag: 'Trust', auth: 'verified',
  query: z.object({
    role: z.enum(['given', 'received']).default('received'),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  }),
  handler: async ({ query, user }) => reviews.getMyReviews(user!.id, query.role, query.cursor, query.limit),
});

// ─── Safety center ────────────────────────────────────────────────────────────

defineRoute({
  router: trustRouter, method: 'get', path: '/safety-center',
  summary: 'Safety center', tag: 'Trust', auth: 'optional',
  handler: async ({ user }) => {
    const { db } = await import('../../shared/db');
    const tips = await db.contentBlock.findMany({
      where: { type: 'HELP', published: true, data: { path: ['category'], equals: 'safety' } },
      orderBy: { order: 'asc' },
    });
    const myReports = user ? await db.report.findMany({
      where: { reporterId: user.id },
      select: { id: true, status: true, targetType: true },
      take: 20,
    }) : [];
    return { tips, myReports };
  },
});

// ─── Admin moderation ─────────────────────────────────────────────────────────

defineRoute({
  router: trustRouter, method: 'get', path: '/admin/listings',
  summary: 'Admin list listings', tag: 'Admin', auth: 'admin', perm: 'listings.moderate',
  query: z.object({
    q: z.string().optional(),
    status: z.string().optional(),
    categoryId: z.string().optional(),
    ownerId: z.string().optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  }),
  handler: async ({ query }) => mod.adminGetListings(query),
});

defineRoute({
  router: trustRouter, method: 'get', path: '/admin/listings/:id',
  summary: 'Admin get listing detail', tag: 'Admin', auth: 'admin', perm: 'listings.moderate',
  params: z.object({ id: z.string() }),
  handler: async ({ params }) => mod.adminGetListing(params.id),
});

defineRoute({
  router: trustRouter, method: 'patch', path: '/admin/listings/:id',
  summary: 'Admin edit listing', tag: 'Admin', auth: 'admin', perm: 'listings.moderate',
  params: z.object({ id: z.string() }),
  body: z.object({
    title: z.string().optional(),
    description: z.string().optional(),
    price: z.number().optional(),
    reasonCode: z.string().min(1),
    note: z.string().optional(),
  }),
  handler: async ({ params, body, admin }) =>
    mod.adminModerateListing(params.id, admin!.id, 'EDIT', body),
});

defineRoute({
  router: trustRouter, method: 'post', path: '/admin/listings/:id/hide',
  summary: 'Admin hide listing', tag: 'Admin', auth: 'admin', perm: 'listings.moderate',
  params: z.object({ id: z.string() }),
  body: z.object({ reasonCode: z.string().min(1), note: z.string().optional() }),
  handler: async ({ params, body, admin }) =>
    mod.adminModerateListing(params.id, admin!.id, 'HIDE', body),
});

defineRoute({
  router: trustRouter, method: 'post', path: '/admin/listings/:id/suspend',
  summary: 'Admin suspend listing', tag: 'Admin', auth: 'admin', perm: 'listings.moderate',
  params: z.object({ id: z.string() }),
  body: z.object({ reasonCode: z.string().min(1), note: z.string().optional() }),
  handler: async ({ params, body, admin }) =>
    mod.adminModerateListing(params.id, admin!.id, 'SUSPEND', body),
});

defineRoute({
  router: trustRouter, method: 'post', path: '/admin/listings/:id/delete',
  summary: 'Admin delete listing', tag: 'Admin', auth: 'admin', perm: 'listings.moderate',
  params: z.object({ id: z.string() }),
  body: z.object({ reasonCode: z.string().min(1), note: z.string().optional() }),
  handler: async ({ params, body, admin }) =>
    mod.adminModerateListing(params.id, admin!.id, 'DELETE', body),
});

defineRoute({
  router: trustRouter, method: 'post', path: '/admin/listings/:id/restore',
  summary: 'Admin restore listing', tag: 'Admin', auth: 'admin', perm: 'listings.moderate',
  params: z.object({ id: z.string() }),
  body: z.object({ reasonCode: z.string().optional(), note: z.string().optional() }),
  handler: async ({ params, body, admin }) =>
    mod.adminModerateListing(params.id, admin!.id, 'RESTORE', { ...body, reasonCode: body.reasonCode ?? 'OTHER' }),
});

defineRoute({
  router: trustRouter, method: 'post', path: '/admin/listings/:id/approve',
  summary: 'Admin approve listing', tag: 'Admin', auth: 'admin', perm: 'listings.moderate',
  params: z.object({ id: z.string() }),
  handler: async ({ params, admin }) =>
    mod.adminModerateListing(params.id, admin!.id, 'APPROVE', { reasonCode: 'OTHER' }),
});

defineRoute({
  router: trustRouter, method: 'get', path: '/admin/moderation/feed',
  summary: 'Moderation feed', tag: 'Admin', auth: 'admin', perm: 'listings.moderate',
  query: z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ query }) => mod.adminGetModerationFeed(query.cursor, query.limit),
});

defineRoute({
  router: trustRouter, method: 'get', path: '/admin/moderation/flagged',
  summary: 'Flagged items', tag: 'Admin', auth: 'admin', perm: 'listings.moderate',
  handler: async () => mod.adminGetFlagged(),
});

// ─── Admin reports ────────────────────────────────────────────────────────────

defineRoute({
  router: trustRouter, method: 'get', path: '/admin/reports',
  summary: 'Admin list reports', tag: 'Admin', auth: 'admin', perm: 'reports.manage',
  query: z.object({
    status: z.string().default('OPEN'),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  }),
  handler: async ({ query }) => reports.adminGetReports(query.status, query.cursor, query.limit),
});

defineRoute({
  router: trustRouter, method: 'post', path: '/admin/reports/:id/resolve',
  summary: 'Resolve a report', tag: 'Admin', auth: 'admin', perm: 'reports.manage',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    decision: z.enum(['ACTION', 'DISMISS']),
    reasonCode: z.string().optional(),
    note: z.string().optional(),
  }),
  handler: async ({ params, body, admin }) => reports.adminResolveReport(params.id, admin!.id, body),
});

// ─── Admin user sanctions ─────────────────────────────────────────────────────

defineRoute({
  router: trustRouter, method: 'post', path: '/admin/users/:id/suspend',
  summary: 'Suspend user', tag: 'Admin', auth: 'admin', perm: 'users.suspend',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ reasonCode: z.string().min(1), days: z.number().int().positive().optional() }),
  handler: async ({ params, body, admin }) =>
    mod.adminSuspendUser(params.id, admin!.id, body),
});

defineRoute({
  router: trustRouter, method: 'post', path: '/admin/users/:id/ban',
  summary: 'Ban user', tag: 'Admin', auth: 'admin', perm: 'users.suspend',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ reasonCode: z.string().min(1) }),
  handler: async ({ params, body, admin }) =>
    mod.adminSuspendUser(params.id, admin!.id, { ...body, ban: true }),
});

defineRoute({
  router: trustRouter, method: 'post', path: '/admin/users/:id/restore',
  summary: 'Restore user', tag: 'Admin', auth: 'admin', perm: 'users.suspend',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, admin }) => mod.adminRestoreUser(params.id, admin!.id),
});

defineRoute({
  router: trustRouter, method: 'post', path: '/admin/users/:id/revoke-sessions',
  summary: 'Revoke user sessions', tag: 'Admin', auth: 'admin', perm: 'users.suspend',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, admin }) => mod.adminRevokeSessions(params.id, admin!.id),
});

// ─── Admin appeals ────────────────────────────────────────────────────────────

defineRoute({
  router: trustRouter, method: 'get', path: '/admin/appeals',
  summary: 'Admin list appeals', tag: 'Admin', auth: 'admin', perm: 'appeals.manage',
  query: z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ query }) => mod.adminGetAppeals(query.cursor, query.limit),
});

defineRoute({
  router: trustRouter, method: 'post', path: '/admin/appeals/:id/decide',
  summary: 'Decide an appeal', tag: 'Admin', auth: 'admin', perm: 'appeals.manage',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ decision: z.enum(['UPHELD', 'OVERTURNED']), note: z.string().optional() }),
  handler: async ({ params, body, admin }) => mod.adminDecideAppeal(params.id, admin!.id, body),
});

// ─── Admin blacklist ──────────────────────────────────────────────────────────

defineRoute({
  router: trustRouter, method: 'get', path: '/admin/blacklist',
  summary: 'List blacklist', tag: 'Admin', auth: 'admin', perm: 'blacklist.manage',
  query: z.object({ type: z.string().optional(), cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ query }) => mod.listBlacklist(query.type, query.cursor, query.limit),
});

defineRoute({
  router: trustRouter, method: 'post', path: '/admin/blacklist',
  summary: 'Add to blacklist', tag: 'Admin', auth: 'admin', perm: 'blacklist.manage',
  body: z.object({
    type: z.enum(['PHONE', 'EMAIL', 'DEVICE', 'KEYWORD', 'PHASH']),
    value: z.string().min(1),
    note: z.string().optional(),
  }),
  handler: async ({ body, admin }) => mod.createBlacklist(admin!.id, body),
});

defineRoute({
  router: trustRouter, method: 'delete', path: '/admin/blacklist/:id',
  summary: 'Remove from blacklist', tag: 'Admin', auth: 'admin', perm: 'blacklist.manage',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, admin }) => mod.deleteBlacklist(params.id, admin!.id),
});

// ─── Admin reviews ────────────────────────────────────────────────────────────

defineRoute({
  router: trustRouter, method: 'get', path: '/admin/reviews',
  summary: 'Admin list reviews', tag: 'Admin', auth: 'admin', perm: 'listings.moderate',
  query: z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ query }) => {
    const { db } = await import('../../shared/db');
    const { paginate, decodeCursor } = await import('../../shared/pagination');
    const offset = query.cursor ? decodeCursor(query.cursor).o : 0;
    const items = await db.review.findMany({ orderBy: { createdAt: 'desc' }, skip: offset, take: query.limit + 1 });
    return paginate(items, query.limit, offset);
  },
});

defineRoute({
  router: trustRouter, method: 'post', path: '/admin/reviews/:id/hide',
  summary: 'Admin hide review', tag: 'Admin', auth: 'admin', perm: 'listings.moderate',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ reasonCode: z.string().min(1) }),
  handler: async ({ params, body, admin }) => reviews.adminHideReview(params.id, admin!.id, body.reasonCode),
});

defineRoute({
  router: trustRouter, method: 'post', path: '/admin/reviews/:id/unhide',
  summary: 'Admin unhide review', tag: 'Admin', auth: 'admin', perm: 'listings.moderate',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, admin }) => reviews.adminUnhideReview(params.id, admin!.id),
});

// ─── Admin users ──────────────────────────────────────────────────────────────

defineRoute({
  router: trustRouter, method: 'get', path: '/admin/users',
  summary: 'Admin list users', tag: 'Admin', auth: 'admin', perm: 'users.read',
  query: z.object({ q: z.string().optional(), cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ query }) => {
    const { db } = await import('../../shared/db');
    const { paginate, decodeCursor } = await import('../../shared/pagination');
    const offset = query.cursor ? decodeCursor(query.cursor).o : 0;
    const where: Record<string, unknown> = { deletedAt: null };
    if (query.q) {
      where.OR = [
        { email: { contains: query.q, mode: 'insensitive' } },
        { fullName: { contains: query.q, mode: 'insensitive' } },
        { id: query.q },
      ];
    }
    const users = await db.user.findMany({
      where: where as never,
      orderBy: { createdAt: 'desc' },
      skip: offset,
      take: query.limit + 1,
      select: { id: true, fullName: true, email: true, status: true, fraudScore: true, createdAt: true },
    });
    return paginate(users, query.limit, offset);
  },
});

defineRoute({
  router: trustRouter, method: 'get', path: '/admin/users/:id',
  summary: 'Admin get user', tag: 'Admin', auth: 'admin', perm: 'users.read',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params }) => {
    const { db } = await import('../../shared/db');
    const user = await db.user.findUnique({
      where: { id: params.id },
      select: { id: true, fullName: true, email: true, phone: true, status: true, statusReason: true, statusUntil: true, fraudScore: true, badges: true, capabilities: true, createdAt: true, deletedAt: true },
    });
    if (!user) throw (await import('../../shared/errors')).E.notFound();
    const [listingCount, reportCount, sanctions] = await Promise.all([
      db.listing.count({ where: { ownerId: params.id, deletedAt: null } }),
      db.report.count({ where: { targetType: 'USER', targetId: params.id, status: 'OPEN' } }),
      db.moderationAction.findMany({ where: { targetType: 'USER', targetId: params.id }, orderBy: { createdAt: 'desc' }, take: 10 }),
    ]);
    return { ...user, listingCount, openReports: reportCount, sanctionsHistory: sanctions };
  },
});

defineRoute({
  router: trustRouter, method: 'patch', path: '/admin/users/:id',
  summary: 'Admin update user', tag: 'Admin', auth: 'admin', perm: 'users.read',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ fullName: z.string().optional(), language: z.enum(['AR', 'EN']).optional() }),
  handler: async ({ params, body, admin }) => {
    const { db } = await import('../../shared/db');
    const { audit } = await import('../../shared/audit');
    const user = await db.user.findUnique({ where: { id: params.id }, select: { fullName: true, language: true } });
    if (!user) throw (await import('../../shared/errors')).E.notFound();
    const updated = await db.user.update({ where: { id: params.id }, data: body as never });
    await audit.log({ actor: { type: 'ADMIN', id: admin!.id }, action: 'USER_UPDATED', entity: 'User', entityId: params.id, before: user, after: body });
    return { id: updated.id, fullName: updated.fullName, language: updated.language };
  },
});

defineRoute({
  router: trustRouter, method: 'post', path: '/admin/users/:id/badges',
  summary: 'Add badge to user', tag: 'Admin', auth: 'admin', perm: 'users.read',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ badge: z.string().min(1) }),
  handler: async ({ params, body, admin }) => {
    const { db } = await import('../../shared/db');
    const { audit } = await import('../../shared/audit');
    const user = await db.user.findUnique({ where: { id: params.id }, select: { badges: true } });
    if (!user) throw (await import('../../shared/errors')).E.notFound();
    const badges = [...new Set([...user.badges, body.badge])];
    await db.user.update({ where: { id: params.id }, data: { badges } });
    await audit.log({ actor: { type: 'ADMIN', id: admin!.id }, action: 'BADGE_ADDED', entity: 'User', entityId: params.id, after: { badge: body.badge } });
    return { badges };
  },
});

defineRoute({
  router: trustRouter, method: 'delete', path: '/admin/users/:id/badges/:badge',
  summary: 'Remove badge from user', tag: 'Admin', auth: 'admin', perm: 'users.read',
  params: z.object({ id: z.string().uuid(), badge: z.string() }),
  handler: async ({ params, admin }) => {
    const { db } = await import('../../shared/db');
    const { audit } = await import('../../shared/audit');
    const user = await db.user.findUnique({ where: { id: params.id }, select: { badges: true } });
    if (!user) throw (await import('../../shared/errors')).E.notFound();
    const badges = user.badges.filter((b) => b !== params.badge);
    await db.user.update({ where: { id: params.id }, data: { badges } });
    await audit.log({ actor: { type: 'ADMIN', id: admin!.id }, action: 'BADGE_REMOVED', entity: 'User', entityId: params.id, after: { badge: params.badge } });
    return { badges };
  },
});

// ─── Admin verifications ──────────────────────────────────────────────────────

defineRoute({
  router: trustRouter, method: 'get', path: '/admin/verifications',
  summary: 'List verification requests', tag: 'Admin', auth: 'admin', perm: 'verification.review',
  query: z.object({ status: z.string().default('PENDING'), cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ query }) => {
    const { db } = await import('../../shared/db');
    const { paginate, decodeCursor } = await import('../../shared/pagination');
    const offset = query.cursor ? decodeCursor(query.cursor).o : 0;
    const items = await db.verificationRequest.findMany({
      where: { status: query.status },
      orderBy: { createdAt: 'desc' },
      skip: offset,
      take: query.limit + 1,
      include: { user: { select: { id: true, fullName: true, email: true } } },
    });
    return paginate(items, query.limit, offset);
  },
});

defineRoute({
  router: trustRouter, method: 'post', path: '/admin/verifications/:id/decide',
  summary: 'Decide verification', tag: 'Admin', auth: 'admin', perm: 'verification.review',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ decision: z.enum(['APPROVE', 'REJECT']), reason: z.string().optional() }),
  handler: async ({ params, body, admin }) => {
    const { db } = await import('../../shared/db');
    const { audit } = await import('../../shared/audit');
    const { notify } = await import('../../shared/notify');
    const { E } = await import('../../shared/errors');
    const req = await db.verificationRequest.findUnique({ where: { id: params.id }, include: { user: true } });
    if (!req || req.status !== 'PENDING') throw E.notFound();
    if (body.decision === 'REJECT' && !body.reason) throw E.badRequest('VALIDATION_ERROR');

    const status = body.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    await db.verificationRequest.update({ where: { id: params.id }, data: { status, reason: body.reason, decidedBy: admin!.id, decidedAt: new Date() } });

    if (body.decision === 'APPROVE') {
      if (req.kind === 'USER') {
        const badges = [...new Set([...req.user.badges, 'VERIFIED'])];
        await db.user.update({ where: { id: req.userId }, data: { badges } });
      } else if (req.kind === 'BUSINESS') {
        await db.businessProfile.updateMany({ where: { ownerId: req.userId }, data: { verifiedAt: new Date() } });
        const badges = [...new Set([...req.user.badges, 'VERIFIED_BUSINESS'])];
        await db.user.update({ where: { id: req.userId }, data: { badges } });
      }
      await notify(req.userId, 'verification_approved', {}, { dedupeKey: `va:${params.id}`, data: { verificationId: params.id } });
    } else {
      await notify(req.userId, 'verification_rejected', { reason: body.reason ?? '' }, { dedupeKey: `vr:${params.id}`, data: { verificationId: params.id } });
    }

    await audit.log({ actor: { type: 'ADMIN', id: admin!.id }, action: `VERIFICATION_${status}`, entity: 'VerificationRequest', entityId: params.id, after: { status, reason: body.reason } });
    return { ok: true };
  },
});

defineRoute({
  router: trustRouter, method: 'get', path: '/admin/verifications/:id/documents/:i',
  summary: 'Get verification document', tag: 'Admin', auth: 'admin', perm: 'verification.review',
  params: z.object({ id: z.string().uuid(), i: z.coerce.number().int().min(0) }),
  handler: async ({ params }) => {
    const { db } = await import('../../shared/db');
    const { E } = await import('../../shared/errors');
    const { storage } = await import('../../shared/storage');
    const req = await db.verificationRequest.findUnique({ where: { id: params.id } });
    if (!req) throw E.notFound();
    const key = req.documentKeys[params.i];
    if (!key) throw E.notFound();
    const url = storage.signedUrl(key);
    return { url, expiresInSec: 300 };
  },
});
