import { Router } from 'express';
import { z } from 'zod';
import { defineRoute } from '../../shared/route';
import * as svc from './service';
import { searchListings } from '../search/service';

export const jobsRouter = Router();

// ─── Employer profile ─────────────────────────────────────────────────────────

defineRoute({
  router: jobsRouter, method: 'put', path: '/me/employer-profile',
  summary: 'Update employer profile', tag: 'Jobs', auth: 'verified',
  body: z.object({
    companyName: z.string().min(1).max(100),
    description: z.string().max(2000).optional(),
    website: z.string().url().optional(),
    logoMediaId: z.string().uuid().optional(),
  }),
  handler: async ({ body, user }) => svc.putEmployerProfile(user!.id, body),
});

defineRoute({
  router: jobsRouter, method: 'get', path: '/me/employer-profile',
  summary: 'Get employer profile', tag: 'Jobs', auth: 'user',
  handler: async ({ user }) => svc.getEmployerProfile(user!.id),
});

// ─── Job listings ─────────────────────────────────────────────────────────────

defineRoute({
  router: jobsRouter, method: 'post', path: '/jobs',
  summary: 'Create job listing', tag: 'Jobs', auth: 'verified',
  body: z.object({
    title: z.string().min(1).max(200),
    description: z.string().min(10),
    employmentType: z.string(),
    salaryMin: z.number().optional(),
    salaryMax: z.number().optional(),
    currency: z.enum(['SDG', 'USD']).optional(),
    cityId: z.string().optional(),
    locationName: z.string().max(200).optional(),
    deadline: z.string().optional(),
    requirements: z.string().max(2000).optional(),
    benefits: z.string().max(1000).optional(),
    screeningQuestions: z.string().max(2000).optional(),
  }),
  handler: async ({ body, user }) => svc.createJob(user!.id, body),
});

defineRoute({
  router: jobsRouter, method: 'get', path: '/jobs',
  summary: 'Search jobs', tag: 'Jobs', auth: 'optional',
  query: z.object({
    q: z.string().optional(),
    categoryId: z.string().uuid().optional(),
    cityId: z.string().optional(),
    minPrice: z.coerce.number().optional(),
    maxPrice: z.coerce.number().optional(),
    currency: z.enum(['SDG', 'USD']).optional(),
    sort: z.enum(['relevance', 'newest', 'price_asc', 'price_desc']).optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  }),
  handler: async ({ query, user }) =>
    searchListings({ ...query, type: 'JOB' }, user?.id),
});

defineRoute({
  router: jobsRouter, method: 'get', path: '/me/jobs',
  summary: 'My job listings', tag: 'Jobs', auth: 'user',
  query: z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ query, user }) => {
    const { getMyListings } = await import('../listings/read');
    return getMyListings(user!.id, 'JOB', query.cursor, query.limit);
  },
});

defineRoute({
  router: jobsRouter, method: 'get', path: '/jobs/:id',
  summary: 'Get job listing', tag: 'Jobs', auth: 'optional',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params }) => {
    const { db } = await import('../../shared/db');
    const { E } = await import('../../shared/errors');
    const l = await db.listing.findUnique({ where: { id: params.id } });
    if (!l || l.deletedAt || l.listingType !== 'JOB') throw E.notFound('NOT_FOUND');
    return l;
  },
});

defineRoute({
  router: jobsRouter, method: 'patch', path: '/jobs/:id',
  summary: 'Update job listing', tag: 'Jobs', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ title: z.string().min(1).max(200).optional(), description: z.string().min(10).optional() }).passthrough(),
  handler: async ({ params, body, user }) => {
    const { db } = await import('../../shared/db');
    const { E } = await import('../../shared/errors');
    const l = await db.listing.findUnique({ where: { id: params.id } });
    if (!l || l.deletedAt || l.listingType !== 'JOB') throw E.notFound('NOT_FOUND');
    if (l.ownerId !== user!.id) throw E.notFound('NOT_FOUND');
    const { patchListing } = await import('../listings/write');
    return patchListing(user!.id, params.id, body as Record<string, unknown>);
  },
});

defineRoute({
  router: jobsRouter, method: 'delete', path: '/jobs/:id',
  summary: 'Delete job listing', tag: 'Jobs', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, user }) => {
    const { db } = await import('../../shared/db');
    const { E } = await import('../../shared/errors');
    const l = await db.listing.findUnique({ where: { id: params.id } });
    if (!l || l.deletedAt || l.listingType !== 'JOB') throw E.notFound('NOT_FOUND');
    if (l.ownerId !== user!.id) throw E.notFound('NOT_FOUND');
    const { deleteListing } = await import('../listings/write');
    return deleteListing(user!.id, params.id);
  },
});

defineRoute({
  router: jobsRouter, method: 'post', path: '/jobs/:id/renew',
  summary: 'Renew job listing', tag: 'Jobs', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, user }) => {
    const { db } = await import('../../shared/db');
    const { E } = await import('../../shared/errors');
    const l = await db.listing.findUnique({ where: { id: params.id } });
    if (!l || l.deletedAt || l.listingType !== 'JOB') throw E.notFound('NOT_FOUND');
    if (l.ownerId !== user!.id) throw E.notFound('NOT_FOUND');
    const { renewListing } = await import('../listings/write');
    return renewListing(user!.id, params.id);
  },
});

// ─── Job alerts ───────────────────────────────────────────────────────────────

defineRoute({
  router: jobsRouter, method: 'get', path: '/job-alerts',
  summary: 'List job alerts', tag: 'Jobs', auth: 'user',
  handler: async ({ user }) => {
    const { db } = await import('../../shared/db');
    const rows = await db.savedSearch.findMany({
      where: { userId: user!.id, query: { path: ['type'], equals: 'JOB' } } as never,
      orderBy: { createdAt: 'desc' },
    });
    return { data: rows };
  },
});

defineRoute({
  router: jobsRouter, method: 'post', path: '/job-alerts',
  summary: 'Create job alert', tag: 'Jobs', auth: 'verified',
  body: z.object({
    name: z.string().min(1).max(60),
    query: z.record(z.unknown()).optional(),
    frequency: z.enum(['INSTANT', 'DAILY']).default('INSTANT'),
  }),
  handler: async ({ body, user }) => {
    const { db } = await import('../../shared/db');
    const { E } = await import('../../shared/errors');
    const count = await db.savedSearch.count({ where: { userId: user!.id } });
    if (count >= 20) throw E.rule('SAVED_SEARCH_LIMIT');
    return db.savedSearch.create({
      data: { userId: user!.id, name: body.name, query: { ...(body.query ?? {}), type: 'JOB' } as never, frequency: body.frequency },
    });
  },
});

defineRoute({
  router: jobsRouter, method: 'patch', path: '/job-alerts/:id',
  summary: 'Update job alert', tag: 'Jobs', auth: 'user',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ name: z.string().min(1).max(60).optional(), frequency: z.enum(['INSTANT', 'DAILY']).optional() }),
  handler: async ({ params, body, user }) => {
    const { db } = await import('../../shared/db');
    const { E } = await import('../../shared/errors');
    const ss = await db.savedSearch.findUnique({ where: { id: params.id } });
    if (!ss || ss.userId !== user!.id) throw E.notFound('SAVED_SEARCH_NOT_FOUND');
    return db.savedSearch.update({ where: { id: params.id }, data: body as never });
  },
});

defineRoute({
  router: jobsRouter, method: 'delete', path: '/job-alerts/:id',
  summary: 'Delete job alert', tag: 'Jobs', auth: 'user',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, user }) => {
    const { db } = await import('../../shared/db');
    const { E } = await import('../../shared/errors');
    const ss = await db.savedSearch.findUnique({ where: { id: params.id } });
    if (!ss || ss.userId !== user!.id) throw E.notFound('SAVED_SEARCH_NOT_FOUND');
    await db.savedSearch.delete({ where: { id: params.id } });
    return { ok: true };
  },
});

// ─── Candidate profile ────────────────────────────────────────────────────────

defineRoute({
  router: jobsRouter, method: 'put', path: '/me/candidate-profile',
  summary: 'Update candidate profile', tag: 'Jobs', auth: 'verified',
  body: z.object({
    dateOfBirth: z.string().optional(),
    nationality: z.string().max(60).optional(),
    city: z.string().max(100).optional(),
    maritalStatus: z.string().optional(),
    hasDrivingLicense: z.boolean().optional(),
    licenseCategory: z.string().optional(),
    licenseIssueDate: z.string().optional(),
    ownsVehicle: z.boolean().optional(),
    vehicleDetails: z.string().max(200).optional(),
    education: z.array(z.object({ institution: z.string(), degree: z.string(), from: z.string(), to: z.string() })).optional(),
    experience: z.array(z.object({ company: z.string(), title: z.string(), from: z.string(), to: z.string(), description: z.string().optional() })).optional(),
    skills: z.array(z.string()).max(30).optional(),
    languages: z.array(z.object({ name: z.string(), level: z.enum(['NATIVE', 'FLUENT', 'INTERMEDIATE', 'BASIC']) })).optional(),
    summary: z.string().max(1000).optional(),
  }),
  handler: async ({ body, user }) => svc.putCandidateProfile(user!.id, body as Record<string, unknown>),
});

defineRoute({
  router: jobsRouter, method: 'get', path: '/me/candidate-profile',
  summary: 'Get candidate profile', tag: 'Jobs', auth: 'user',
  handler: async ({ user }) => svc.getCandidateProfile(user!.id),
});

defineRoute({
  router: jobsRouter, method: 'post', path: '/me/candidate-profile/documents',
  summary: 'Add candidate document', tag: 'Jobs', auth: 'verified',
  body: z.object({ mediaId: z.string().uuid(), slot: z.enum(['PHOTO', 'CV', 'CERTIFICATE']) }),
  handler: async ({ body, user }) => svc.addCandidateDocument(user!.id, body.mediaId, body.slot),
});

defineRoute({
  router: jobsRouter, method: 'delete', path: '/me/candidate-profile/documents/:mediaId',
  summary: 'Remove candidate document', tag: 'Jobs', auth: 'verified',
  params: z.object({ mediaId: z.string().uuid() }),
  handler: async ({ params, user }) => svc.removeCandidateDocument(user!.id, params.mediaId),
});

defineRoute({
  router: jobsRouter, method: 'get', path: '/me/candidate-profile/cv.html',
  summary: 'Get CV as HTML', tag: 'Jobs', auth: 'user',
  query: z.object({ layout: z.enum(['classic', 'modern', 'compact']).default('classic') }),
  handler: async ({ query, user, res }) => {
    const html = await svc.getCvHtml(user!.id, query.layout);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(html);
    return null;
  },
});

// ─── Applications ─────────────────────────────────────────────────────────────

defineRoute({
  router: jobsRouter, method: 'post', path: '/jobs/:id/apply',
  summary: 'Apply to job', tag: 'Jobs', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    tier: z.enum(['QUICK', 'FULL']),
    quick: z.object({ fullName: z.string(), phone: z.string(), email: z.string().email(), city: z.string(), summary: z.string().optional() }).optional(),
    documentMediaIds: z.array(z.string().uuid()).optional(),
    answers: z.record(z.unknown()).optional(),
  }),
  handler: async ({ params, body, user }) => svc.applyToJob(user!.id, params.id, body),
});

defineRoute({
  router: jobsRouter, method: 'get', path: '/jobs/:id/applications',
  summary: 'List job applications (employer)', tag: 'Jobs', auth: 'user',
  params: z.object({ id: z.string().uuid() }),
  query: z.object({ status: z.string().optional() }),
  handler: async ({ params, query, user }) => svc.listApplications(params.id, user!.id, query.status),
});

defineRoute({
  router: jobsRouter, method: 'get', path: '/applications/:id',
  summary: 'Get application', tag: 'Jobs', auth: 'user',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, user }) => svc.getApplication(params.id, user!.id),
});

defineRoute({
  router: jobsRouter, method: 'patch', path: '/applications/:id',
  summary: 'Update application status', tag: 'Jobs', auth: 'user',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    status: z.enum(['SHORTLISTED', 'INTERVIEW', 'REJECTED', 'HIRED']),
    notes: z.string().max(2000).optional(),
  }),
  handler: async ({ params, body, user }) => svc.patchApplication(params.id, user!.id, body.status, body.notes),
});

defineRoute({
  router: jobsRouter, method: 'get', path: '/applications/:id/documents/:ref',
  summary: 'Get application document signed URL', tag: 'Jobs', auth: 'user',
  params: z.object({ id: z.string().uuid(), ref: z.string() }),
  handler: async ({ params, user }) => svc.getApplicationDocument(params.id, params.ref, user!.id),
});

defineRoute({
  router: jobsRouter, method: 'get', path: '/me/applications',
  summary: 'My applications', tag: 'Jobs', auth: 'user',
  query: z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }),
  handler: async ({ query, user }) => svc.myApplications(user!.id, query.cursor, query.limit),
});

defineRoute({
  router: jobsRouter, method: 'post', path: '/applications/:id/withdraw',
  summary: 'Withdraw application', tag: 'Jobs', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, user }) => svc.withdrawApplication(params.id, user!.id),
});

// ─── CV build requests ────────────────────────────────────────────────────────

defineRoute({
  router: jobsRouter, method: 'post', path: '/cv-requests',
  summary: 'Create CV build request', tag: 'Jobs', auth: 'verified',
  body: z.object({ payload: z.record(z.unknown()) }),
  handler: async ({ body, user }) => svc.createCvRequest(user!.id, body.payload),
});

defineRoute({
  router: jobsRouter, method: 'get', path: '/me/cv-requests',
  summary: 'My CV requests', tag: 'Jobs', auth: 'user',
  handler: async ({ user }) => svc.myCvRequests(user!.id),
});

defineRoute({
  router: jobsRouter, method: 'post', path: '/cv-requests/:id/approve',
  summary: 'Approve CV', tag: 'Jobs', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  handler: async ({ params, user }) => svc.approveCvRequest(params.id, user!.id),
});

defineRoute({
  router: jobsRouter, method: 'post', path: '/cv-requests/:id/revision',
  summary: 'Request CV revision', tag: 'Jobs', auth: 'verified',
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ note: z.string().min(1).max(1000) }),
  handler: async ({ params, body, user }) => svc.revisionCvRequest(params.id, user!.id, body.note),
});
