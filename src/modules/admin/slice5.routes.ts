import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { defineRoute } from '../../shared/route';
import { registry } from '../../shared/route';
import { requireAdmin, requirePerm } from '../../shared/auth';
import { sendCsv } from '../../shared/csv';
import * as content from './content';
import * as dash from './dashboard';

// Strict ISO-8601 datetime validation shared by every date input in this router
const isoDateTime = z.string().datetime({ offset: true });

export const adminSlice5Router = Router();

// ─── Admin document upload (for CV portal) ────────────────────────────────────

const memUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

// OpenAPI entry for the raw multipart admin document upload
registry.registerPath({
  method: 'post', path: '/api/v1/admin/media/documents',
  summary: 'Upload an admin document (CV portal)', tags: ['Admin'],
  security: [{ bearerAuth: [] }],
  request: { body: { content: { 'multipart/form-data': { schema: { type: 'object' } } } } },
  responses: { 200: { description: 'Uploaded document asset' } },
});

adminSlice5Router.post(
  '/admin/media/documents',
  requireAdmin,
  requirePerm('cv.manage'),
  memUpload.single('file'),
  async (req: Request, res: Response, next) => {
    try {
      const admin = (req as Request & { admin: { id: string } }).admin;
      if (!req.file) { res.status(400).json({ error: { code: 'NO_FILE' } }); return; }
      const { uploadDocument } = await import('../media/service');
      const result = await uploadDocument(admin.id, req.file.buffer);
      res.json(result);
    } catch (e) { next(e); }
  },
);

// ─── Dashboard ────────────────────────────────────────────────────────────────

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/dashboard/kpis',
  summary: 'Dashboard KPIs', tag: 'Admin', auth: 'admin', perm: 'analytics.read',
  handler: async () => dash.getDashboardKpis(),
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/system-health',
  summary: 'System health', tag: 'Admin', auth: 'admin', perm: 'analytics.read',
  handler: async () => dash.getSystemHealth(),
});

// ─── Settings extras ──────────────────────────────────────────────────────────

defineRoute({
  router: adminSlice5Router, method: 'patch', path: '/admin/media-limits',
  summary: 'Update media limits', tag: 'Admin', auth: 'admin', perm: '*',
  body: z.object({
    photoMaxMB: z.number().positive().optional(),
    videoMaxMB: z.number().positive().optional(),
    videoMaxSeconds: z.number().positive().optional(),
    maxPhotos: z.number().int().positive().optional(),
  }),
  handler: async ({ body, admin }) => content.updateMediaLimits(admin!.id, body),
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/settings-history',
  summary: 'Settings change history', tag: 'Admin', auth: 'admin', perm: '*',
  query: z.object({ key: z.string().min(1), cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ query }) => content.getSettingsHistory(query.key, query.cursor, query.limit),
});

// ─── Content CRUD ─────────────────────────────────────────────────────────────

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/content',
  summary: 'List content blocks', tag: 'Admin', auth: 'admin', perm: '*',
  query: z.object({ type: z.string().optional(), slug: z.string().optional() }),
  handler: async ({ query }) => content.listContent(query.type, query.slug),
});

defineRoute({
  router: adminSlice5Router, method: 'post', path: '/admin/content',
  summary: 'Create content block', tag: 'Admin', auth: 'admin', perm: '*',
  body: z.object({
    type: z.enum(['BANNER', 'HELP', 'PAGE']),
    slug: z.string().min(1).max(100),
    titleAr: z.string().min(1), titleEn: z.string().min(1),
    bodyAr: z.string().optional(), bodyEn: z.string().optional(),
    data: z.record(z.unknown()).optional(),
    startsAt: isoDateTime.optional(), endsAt: isoDateTime.optional(),
    order: z.number().int().default(0), published: z.boolean().default(false),
  }).refine((d) => !d.startsAt || !d.endsAt || new Date(d.startsAt) <= new Date(d.endsAt), { message: 'startsAt must precede endsAt' }),
  handler: async ({ body, admin }) => content.createContent(admin!.id, body),
});

defineRoute({
  router: adminSlice5Router, method: 'patch', path: '/admin/content/:id',
  summary: 'Update content block', tag: 'Admin', auth: 'admin', perm: '*',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    titleAr: z.string().optional(), titleEn: z.string().optional(),
    bodyAr: z.string().optional(), bodyEn: z.string().optional(),
    data: z.record(z.unknown()).optional(),
    startsAt: isoDateTime.nullable().optional(), endsAt: isoDateTime.nullable().optional(),
    order: z.number().int().optional(), published: z.boolean().optional(),
  }).refine((d) => !d.startsAt || !d.endsAt || new Date(d.startsAt) <= new Date(d.endsAt), { message: 'startsAt must precede endsAt' }),
  handler: async ({ params, body, admin }) => content.updateContent(params.id, admin!.id, body),
});

defineRoute({
  router: adminSlice5Router, method: 'delete', path: '/admin/content/:id',
  summary: 'Delete content block', tag: 'Admin', auth: 'admin', perm: '*',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, admin }) => content.deleteContent(params.id, admin!.id),
});

// ─── Public content ───────────────────────────────────────────────────────────

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/content',
  summary: 'Get content', tag: 'Content', auth: 'public',
  query: z.object({ type: z.string().optional(), slug: z.string().optional() }),
  handler: async ({ query }) => content.getPublicContent(query.type ?? 'PAGE', query.slug),
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/help',
  summary: 'Help articles', tag: 'Content', auth: 'public',
  handler: async () => content.getPublicContent('HELP'),
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/help/:slug',
  summary: 'Help article by slug', tag: 'Content', auth: 'public',
  params: z.object({ slug: z.string() }),
  handler: async ({ params }) => content.getPublicContent('HELP', params.slug),
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/pages/:slug',
  summary: 'Page by slug', tag: 'Content', auth: 'public',
  params: z.object({ slug: z.string() }),
  handler: async ({ params }) => content.getPublicContent('PAGE', params.slug),
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/banners',
  summary: 'Active banners', tag: 'Content', auth: 'public',
  query: z.object({ placement: z.string().optional(), lang: z.string().optional() }),
  handler: async ({ query }) => content.getPublicContent('BANNER', undefined, query.placement, query.lang),
});

// ─── Legal ────────────────────────────────────────────────────────────────────

defineRoute({
  router: adminSlice5Router, method: 'post', path: '/admin/legal',
  summary: 'Create legal version', tag: 'Admin', auth: 'admin', perm: '*',
  body: z.object({
    type: z.string().min(1), titleAr: z.string().min(1), titleEn: z.string().min(1),
    bodyAr: z.string().min(1), bodyEn: z.string().min(1),
    effectiveAt: isoDateTime, requiresAcceptance: z.boolean().optional(),
  }),
  handler: async ({ body, admin }) => content.createLegalVersion(admin!.id, body),
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/legal',
  summary: 'List legal versions', tag: 'Admin', auth: 'admin', perm: '*',
  handler: async () => content.listLegalVersions(),
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/legal/:type',
  summary: 'Get latest legal document', tag: 'Content', auth: 'public',
  params: z.object({ type: z.string() }),
  handler: async ({ params }) => content.getLatestLegal(params.type),
});

defineRoute({
  router: adminSlice5Router, method: 'post', path: '/legal/:type/accept',
  summary: 'Accept legal document', tag: 'Content', auth: 'user',
  params: z.object({ type: z.string() }),
  handler: async ({ params, user }) => content.acceptLegal(user!.id, params.type),
});

// ─── Translations ─────────────────────────────────────────────────────────────

defineRoute({
  router: adminSlice5Router, method: 'put', path: '/admin/translations',
  summary: 'Upsert translations', tag: 'Admin', auth: 'admin', perm: '*',
  body: z.object({ items: z.array(z.object({ key: z.string().min(1), ar: z.string(), en: z.string() })).max(200) }),
  handler: async ({ body, admin }) => content.upsertTranslations(admin!.id, body.items),
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/translations/missing',
  summary: 'Missing translations', tag: 'Admin', auth: 'admin', perm: '*',
  handler: async () => content.getMissingTranslations(),
});

// ─── Exchange rates ───────────────────────────────────────────────────────────

defineRoute({
  router: adminSlice5Router, method: 'post', path: '/admin/exchange-rates',
  summary: 'Set exchange rate', tag: 'Admin', auth: 'admin', perm: '*',
  body: z.object({ base: z.string().length(3), quote: z.string().length(3), rate: z.number().positive() }),
  handler: async ({ body, admin }) => content.createExchangeRate(admin!.id, body),
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/exchange-rates',
  summary: 'List exchange rates', tag: 'Admin', auth: 'admin', perm: '*',
  handler: async () => content.listExchangeRates(),
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/exchange-rate',
  summary: 'Get current exchange rate (public)', tag: 'Config', auth: 'public',
  query: z.object({ base: z.string().default('USD'), quote: z.string().default('SDG') }),
  handler: async ({ query }) => content.getExchangeRate(query.base, query.quote),
});

// ─── Geo CRUD ─────────────────────────────────────────────────────────────────

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/geo/states',
  summary: 'List states', tag: 'Admin', auth: 'admin', perm: '*',
  handler: async () => content.listPlaces('STATE'),
});

defineRoute({
  router: adminSlice5Router, method: 'post', path: '/admin/geo/states',
  summary: 'Create state', tag: 'Admin', auth: 'admin', perm: '*',
  body: z.object({ nameAr: z.string().min(1), nameEn: z.string().min(1), countryCode: z.string().optional() }),
  handler: async ({ body, admin }) => content.createPlace(admin!.id, { level: 'STATE', ...body }),
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/geo/cities',
  summary: 'List cities', tag: 'Admin', auth: 'admin', perm: '*',
  query: z.object({ parentId: z.string().optional() }),
  handler: async ({ query }) => content.listPlaces('CITY', query.parentId),
});

defineRoute({
  router: adminSlice5Router, method: 'post', path: '/admin/geo/cities',
  summary: 'Create city', tag: 'Admin', auth: 'admin', perm: '*',
  body: z.object({ nameAr: z.string().min(1), nameEn: z.string().min(1), parentId: z.string().uuid() }),
  handler: async ({ body, admin }) => content.createPlace(admin!.id, { level: 'CITY', ...body }),
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/geo/neighborhoods',
  summary: 'List neighborhoods', tag: 'Admin', auth: 'admin', perm: '*',
  query: z.object({ parentId: z.string().optional() }),
  handler: async ({ query }) => content.listPlaces('NEIGHBORHOOD', query.parentId),
});

defineRoute({
  router: adminSlice5Router, method: 'post', path: '/admin/geo/neighborhoods',
  summary: 'Create neighborhood', tag: 'Admin', auth: 'admin', perm: '*',
  body: z.object({ nameAr: z.string().min(1), nameEn: z.string().min(1), parentId: z.string().uuid() }),
  handler: async ({ body, admin }) => content.createPlace(admin!.id, { level: 'NEIGHBORHOOD', ...body }),
});

defineRoute({
  router: adminSlice5Router, method: 'patch', path: '/admin/geo/:id',
  summary: 'Update place', tag: 'Admin', auth: 'admin', perm: '*',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ nameAr: z.string().optional(), nameEn: z.string().optional(), isActive: z.boolean().optional() }),
  handler: async ({ params, body, admin }) => content.updatePlace(params.id, admin!.id, body),
});

defineRoute({
  router: adminSlice5Router, method: 'delete', path: '/admin/geo/states/:id',
  summary: 'Delete state', tag: 'Admin', auth: 'admin', perm: '*',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, admin }) => content.deletePlace(params.id, admin!.id),
});

defineRoute({
  router: adminSlice5Router, method: 'delete', path: '/admin/geo/cities/:id',
  summary: 'Delete city', tag: 'Admin', auth: 'admin', perm: '*',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, admin }) => content.deletePlace(params.id, admin!.id),
});

defineRoute({
  router: adminSlice5Router, method: 'delete', path: '/admin/geo/neighborhoods/:id',
  summary: 'Delete neighborhood', tag: 'Admin', auth: 'admin', perm: '*',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, admin }) => content.deletePlace(params.id, admin!.id),
});

defineRoute({
  router: adminSlice5Router, method: 'delete', path: '/admin/geo/:id',
  summary: 'Delete place', tag: 'Admin', auth: 'admin', perm: '*',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, admin }) => content.deletePlace(params.id, admin!.id),
});

// ─── Broadcasts ───────────────────────────────────────────────────────────────

defineRoute({
  router: adminSlice5Router, method: 'post', path: '/admin/broadcasts',
  summary: 'Create broadcast', tag: 'Admin', auth: 'admin', perm: '*',
  body: z.object({
    titleAr: z.string().min(1), titleEn: z.string().min(1),
    bodyAr: z.string().min(1), bodyEn: z.string().min(1),
    audience: z.record(z.unknown()),
    scheduledAt: isoDateTime.optional(),
  }),
  handler: async ({ body, admin }) => dash.createBroadcast(admin!.id, body),
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/broadcasts',
  summary: 'List broadcasts', tag: 'Admin', auth: 'admin', perm: '*',
  query: z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ query }) => dash.listBroadcasts(query.cursor, query.limit),
});

defineRoute({
  router: adminSlice5Router, method: 'patch', path: '/admin/broadcasts/:id',
  summary: 'Cancel broadcast', tag: 'Admin', auth: 'admin', perm: '*',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ status: z.literal('CANCELLED') }),
  handler: async ({ params, admin }) => dash.cancelBroadcast(params.id, admin!.id),
});

// ─── Support tickets ──────────────────────────────────────────────────────────

defineRoute({
  router: adminSlice5Router, method: 'post', path: '/support/tickets',
  summary: 'Create support ticket', tag: 'Support', auth: 'optional', limit: 'strict',
  body: z.object({
    subject: z.string().min(1).max(120),
    message: z.string().min(1).max(2000),
    category: z.string().optional(),
    email: z.string().email().optional(),
  }),
  handler: async ({ body, user }) => dash.createTicket({ userId: user?.id, email: body.email, subject: body.subject, category: body.category, message: body.message }),
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/me/support/tickets',
  summary: 'My support tickets', tag: 'Support', auth: 'user',
  query: z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ query, user }) => dash.getMyTickets(user!.id, query.cursor, query.limit),
});

defineRoute({
  router: adminSlice5Router, method: 'post', path: '/support/tickets/:id/messages',
  summary: 'Add message to ticket', tag: 'Support', auth: 'user',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    body: z.string().min(1).max(2000).optional(),
    message: z.string().min(1).max(2000).optional(),
  }),
  handler: async ({ params, body, user }) => {
    const text = body.body ?? body.message;
    if (!text) throw (await import('../../shared/errors')).E.badRequest('VALIDATION_ERROR');
    return dash.addTicketMessage(params.id, user!.id, text);
  },
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/tickets',
  summary: 'Admin list tickets', tag: 'Admin', auth: 'admin', perm: 'tickets.manage',
  query: z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ query }) => dash.adminGetTickets(query.cursor, query.limit),
});

defineRoute({
  router: adminSlice5Router, method: 'post', path: '/admin/tickets/:id/reply',
  summary: 'Admin reply to ticket', tag: 'Admin', auth: 'admin', perm: 'tickets.manage',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    message: z.string().min(1).max(2000).optional(),
    body: z.string().min(1).max(2000).optional(),
  }).refine((d) => !!(d.message ?? d.body), { message: 'message or body required' }),
  handler: async ({ params, body, admin }) => dash.adminReplyTicket(params.id, admin!.id, (body.message ?? body.body)!),
});

defineRoute({
  router: adminSlice5Router, method: 'patch', path: '/admin/tickets/:id',
  summary: 'Admin update ticket', tag: 'Admin', auth: 'admin', perm: 'tickets.manage',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ status: z.enum(['OPEN', 'PENDING', 'CLOSED']).optional(), assignedTo: z.string().optional() }),
  handler: async ({ params, body, admin }) => dash.adminPatchTicket(params.id, admin!.id, body),
});

// ─── CV portal ────────────────────────────────────────────────────────────────

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/cv-requests',
  summary: 'Admin list CV requests', tag: 'Admin', auth: 'admin', perm: 'cv.manage',
  query: z.object({ status: z.string().optional(), cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ query }) => dash.adminGetCvRequests(query.status, query.cursor, query.limit),
});

defineRoute({
  router: adminSlice5Router, method: 'post', path: '/admin/cv-requests/:id/assign',
  summary: 'Assign CV request', tag: 'Admin', auth: 'admin', perm: 'cv.manage',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ adminId: z.string().uuid().optional() }),
  handler: async ({ params, body, admin }) => dash.adminAssignCvRequest(params.id, admin!.id, body.adminId),
});

defineRoute({
  router: adminSlice5Router, method: 'post', path: '/admin/cv-requests/:id/deliver',
  summary: 'Deliver CV', tag: 'Admin', auth: 'admin', perm: 'cv.manage',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ mediaId: z.string().uuid() }),
  handler: async ({ params, body, admin }) => dash.adminDeliverCv(params.id, admin!.id, body.mediaId),
});

defineRoute({
  router: adminSlice5Router, method: 'patch', path: '/admin/cv-requests/:id/status',
  summary: 'Update CV request status', tag: 'Admin', auth: 'admin', perm: 'cv.manage',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ status: z.string().min(1) }),
  handler: async ({ params, body, admin }) => dash.adminPatchCvStatus(params.id, admin!.id, body.status),
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/cv-requests/:id/file',
  summary: 'Get CV file', tag: 'Jobs', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, user }) => dash.getCvFile(params.id, user!.id),
});

// ─── Admin lookup ─────────────────────────────────────────────────────────────

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/lookup/rentals',
  summary: 'Lookup rentals', tag: 'Admin', auth: 'admin', perm: 'lookup.rentals_appointments',
  query: z.object({ q: z.string().optional() }),
  handler: async ({ query }) => {
    const { db } = await import('../../shared/db');
    const where: Record<string, unknown> = { kind: 'RENTAL' };
    if (query.q) where.id = query.q;
    return db.booking.findMany({ where: where as never, take: 20, orderBy: { createdAt: 'desc' } });
  },
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/lookup/appointments',
  summary: 'Lookup appointments', tag: 'Admin', auth: 'admin', perm: 'lookup.rentals_appointments',
  query: z.object({ q: z.string().optional() }),
  handler: async ({ query }) => {
    const { db } = await import('../../shared/db');
    const where: Record<string, unknown> = { kind: 'APPOINTMENT' };
    if (query.q) where.id = query.q;
    return db.booking.findMany({ where: where as never, take: 20, orderBy: { createdAt: 'desc' } });
  },
});

// ─── Analytics endpoints ──────────────────────────────────────────────────────

function parseDateRange(from?: string, to?: string) {
  const now = new Date();
  return {
    from: from ? new Date(from + 'T00:00:00.000Z') : new Date(now.getTime() - 30 * 86400000),
    to: to ? new Date(to + 'T23:59:59.999Z') : now,
  };
}

const dateQuery = z.object({
  from: isoDateTime.optional(),
  to: isoDateTime.optional(),
  format: z.string().optional(),
}).refine((d) => !d.from || !d.to || new Date(d.from) <= new Date(d.to), { message: 'from must precede to' });

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/analytics/overview',
  summary: 'Analytics overview', tag: 'Admin', auth: 'admin', perm: 'analytics.read',
  query: dateQuery,
  handler: async ({ query, res }) => { const { from, to } = parseDateRange(query.from, query.to); const d = await dash.getAnalyticsOverview(from, to); return query.format === 'csv' ? sendCsv(d, res) : d; },
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/analytics/retention',
  summary: 'Retention cohorts', tag: 'Admin', auth: 'admin', perm: 'analytics.read',
  query: dateQuery,
  handler: async ({ query, res }) => { const { from, to } = parseDateRange(query.from, query.to); const d = await dash.getRetentionCohorts(from, to); return query.format === 'csv' ? sendCsv(d, res) : d; },
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/analytics/listings-by-category',
  summary: 'Listings by category', tag: 'Admin', auth: 'admin', perm: 'analytics.read',
  query: dateQuery,
  handler: async ({ query, res }) => { const { from, to } = parseDateRange(query.from, query.to); const d = await dash.getListingsByCategory(from, to); return query.format === 'csv' ? sendCsv(d, res) : d; },
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/analytics/search-trends',
  summary: 'Search trends', tag: 'Admin', auth: 'admin', perm: 'analytics.read',
  query: dateQuery,
  handler: async ({ query, res }) => { const { from, to } = parseDateRange(query.from, query.to); const d = await dash.getSearchTrends(from, to); return query.format === 'csv' ? sendCsv(d, res) : d; },
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/analytics/zero-results',
  summary: 'Zero result searches', tag: 'Admin', auth: 'admin', perm: 'analytics.read',
  query: dateQuery,
  handler: async ({ query, res }) => { const { from, to } = parseDateRange(query.from, query.to); const d = await dash.getZeroResults(from, to); return query.format === 'csv' ? sendCsv(d, res) : d; },
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/analytics/funnel',
  summary: 'Post funnel', tag: 'Admin', auth: 'admin', perm: 'analytics.read',
  query: dateQuery,
  handler: async ({ query, res }) => { const { from, to } = parseDateRange(query.from, query.to); const d = await dash.getPostFunnel(from, to); return query.format === 'csv' ? sendCsv(d, res) : d; },
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/analytics/signup-funnel',
  summary: 'Signup funnel', tag: 'Admin', auth: 'admin', perm: 'analytics.read',
  query: dateQuery,
  handler: async ({ query, res }) => { const { from, to } = parseDateRange(query.from, query.to); const d = await dash.getSignupFunnel(from, to); return query.format === 'csv' ? sendCsv(d, res) : d; },
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/analytics/other-entries',
  summary: 'Other entries analytics', tag: 'Admin', auth: 'admin', perm: 'analytics.read',
  query: z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20), format: z.string().optional() }),
  handler: async ({ query, res }) => { const d = await content.adminGetOtherEntries(query.cursor, query.limit); return query.format === 'csv' ? sendCsv(d, res) : d; },
});

// ─── Event ingestion ──────────────────────────────────────────────────────────

defineRoute({
  router: adminSlice5Router, method: 'post', path: '/events',
  summary: 'Ingest analytics events', tag: 'Analytics', auth: 'optional', limit: 'events',
  body: z.object({
    consent: z.boolean(),
    events: z.array(z.object({
      type: z.string().min(1),
      listingId: z.string().uuid().optional(),
      props: z.record(z.unknown()).optional(),
    })).max(50),
  }),
  handler: async ({ body, user }) => dash.ingestEvents(user?.id, body.consent, body.events),
});

// ─── Catalog admin extras ─────────────────────────────────────────────────────

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/other-entries',
  summary: 'Other entries', tag: 'Admin', auth: 'admin', perm: '*',
  query: z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ query }) => content.adminGetOtherEntries(query.cursor, query.limit),
});

defineRoute({
  router: adminSlice5Router, method: 'post', path: '/admin/other-entries/:id/promote',
  summary: 'Promote other entry to category', tag: 'Admin', auth: 'admin', perm: '*',
  params: z.object({ id: z.string() }),
  body: z.object({ nameEn: z.string().optional(), nameAr: z.string().optional() }),
  handler: async ({ params, body, admin }) => content.adminPromoteOtherEntry(admin!.id, params.id, body),
});

defineRoute({
  router: adminSlice5Router, method: 'get', path: '/admin/categories/:id/preview',
  summary: 'Preview category', tag: 'Admin', auth: 'admin', perm: '*',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params }) => {
    const { db } = await import('../../shared/db');
    const { E } = await import('../../shared/errors');
    const cat = await db.category.findUnique({ where: { id: params.id }, include: { attributes: true, children: true } });
    if (!cat) throw E.notFound();
    const listingCount = await db.listing.count({ where: { categoryId: params.id, deletedAt: null } });
    return { ...cat, listingCount };
  },
});
