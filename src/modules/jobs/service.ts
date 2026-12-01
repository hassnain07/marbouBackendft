import { createHash, randomBytes } from 'crypto';
import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { settings } from '../../shared/settings';
import { notify } from '../../shared/notify';
import { createListing } from '../listings/create';
import { paginate } from '../../shared/pagination';
import { storage } from '../../shared/storage';
import { signMediaToken } from '../../shared/crypto';

// ─── Employer profile ─────────────────────────────────────────────────────────

export async function putEmployerProfile(userId: string, input: {
  companyName: string; description?: string; website?: string; logoMediaId?: string;
}) {
  let logoUrl: string | undefined;
  if (input.logoMediaId) {
    const asset = await db.mediaAsset.findUnique({ where: { id: input.logoMediaId } });
    if (!asset || asset.ownerId !== userId) throw E.badRequest('MEDIA_NOT_OWNED');
    logoUrl = asset.url ?? undefined;
  }

  const profile = { companyName: input.companyName, description: input.description, website: input.website, logoUrl };
  await db.user.update({ where: { id: userId }, data: { employerProfile: profile as never } });

  const u = await db.user.findUnique({ where: { id: userId }, select: { capabilities: true } });
  if (!u!.capabilities.includes('EMPLOYER' as never)) {
    await db.user.update({ where: { id: userId }, data: { capabilities: { push: 'EMPLOYER' as never } } });
  }
  return profile;
}

export async function getEmployerProfile(userId: string) {
  const user = await db.user.findUnique({ where: { id: userId }, select: { employerProfile: true } });
  if (!user?.employerProfile) throw E.notFound('NOT_FOUND');
  return user.employerProfile;
}

// ─── Find or create Jobs category ────────────────────────────────────────────

async function getJobsCategoryId(): Promise<string> {
  const cat = await db.category.findFirst({ where: { slug: 'jobs', isActive: true } });
  if (!cat) throw E.internal('CATEGORY_NOT_FOUND');
  return cat.id;
}

// ─── Create job listing ───────────────────────────────────────────────────────

export async function createJob(ownerId: string, input: {
  title: string; description: string; employmentType: string;
  salaryMin?: number; salaryMax?: number; currency?: string;
  cityId?: string; locationName?: string; deadline?: string;
  requirements?: string; benefits?: string; screeningQuestions?: string;
}) {
  const user = await db.user.findUnique({ where: { id: ownerId }, select: { capabilities: true } });
  if (!user?.capabilities.includes('EMPLOYER' as never)) throw E.forbidden('CAPABILITY_REQUIRED');

  if (input.salaryMin != null && input.salaryMax != null && input.salaryMin > input.salaryMax) {
    throw E.badRequest('VALIDATION_ERROR');
  }
  if (input.deadline) {
    const d = new Date(input.deadline);
    if (isNaN(d.getTime()) || d <= new Date()) throw E.badRequest('VALIDATION_ERROR');
  }

  const categoryId = await getJobsCategoryId();
  const expiryDays = await settings.get<number>('listing.expiryDaysDefault', 30);
  const expiresAt = input.deadline
    ? new Date(new Date(input.deadline).setHours(23, 59, 59, 999))
    : new Date(Date.now() + expiryDays * 86400000);

  const description = input.benefits
    ? `${input.description}\n\n**Benefits:** ${input.benefits}`
    : input.description;

  const result = await createListing(ownerId, {
    categoryId,
    listingType: 'JOB',
    title: input.title,
    description,
    currency: input.currency ?? 'SDG',
    cityId: input.cityId,
    locationName: input.locationName,
    dynamicAttributes: {
      employmentType: input.employmentType,
      ...(input.salaryMin != null ? { salaryMin: input.salaryMin } : {}),
      ...(input.salaryMax != null ? { salaryMax: input.salaryMax } : {}),
      ...(input.deadline ? { deadline: input.deadline } : {}),
      ...(input.requirements ? { requirements: input.requirements } : {}),
      ...(input.screeningQuestions ? { screeningQuestions: input.screeningQuestions } : {}),
    },
    publish: true,
    status: 'PUBLISH',
  });

  // Override expiresAt to deadline if provided
  if (input.deadline) {
    await db.listing.update({ where: { id: result.id }, data: { expiresAt } });
  }

  return result;
}

// ─── Candidate profile ────────────────────────────────────────────────────────

export async function putCandidateProfile(userId: string, input: Record<string, unknown>) {
  const skills = (input.skills as string[] | undefined) ?? [];
  if (skills.length > 30) throw E.badRequest('VALIDATION_ERROR');

  await db.candidateProfile.upsert({
    where: { userId },
    create: { userId, ...buildProfileData(input) },
    update: buildProfileData(input),
  });

  const u = await db.user.findUnique({ where: { id: userId }, select: { capabilities: true } });
  if (!u!.capabilities.includes('CANDIDATE' as never)) {
    await db.user.update({ where: { id: userId }, data: { capabilities: { push: 'CANDIDATE' as never } } });
  }

  return db.candidateProfile.findUnique({ where: { userId } });
}

function buildProfileData(input: Record<string, unknown>) {
  return {
    dateOfBirth: input.dateOfBirth ? new Date(input.dateOfBirth as string) : undefined,
    nationality: input.nationality as string | undefined,
    city: input.city as string | undefined,
    maritalStatus: input.maritalStatus as string | undefined,
    hasDrivingLicense: (input.hasDrivingLicense as boolean | undefined) ?? false,
    licenseCategory: input.licenseCategory as string | undefined,
    licenseIssueDate: input.licenseIssueDate ? new Date(input.licenseIssueDate as string) : undefined,
    ownsVehicle: (input.ownsVehicle as boolean | undefined) ?? false,
    vehicleDetails: input.vehicleDetails as string | undefined,
    education: (input.education as never) ?? [],
    experience: (input.experience as never) ?? [],
    skills: (input.skills as string[] | undefined) ?? [],
    languages: (input.languages as never) ?? [],
    summary: input.summary as string | undefined,
  };
}

export async function getCandidateProfile(userId: string) {
  const p = await db.candidateProfile.findUnique({ where: { userId } });
  if (!p) throw E.notFound('NOT_FOUND');
  return p;
}

export async function addCandidateDocument(userId: string, mediaId: string, slot: 'PHOTO' | 'CV' | 'CERTIFICATE') {
  const asset = await db.mediaAsset.findUnique({ where: { id: mediaId } });
  if (!asset || asset.ownerId !== userId) throw E.badRequest('MEDIA_NOT_OWNED');
  if (!asset.isPrivate) throw E.badRequest('MEDIA_NOT_OWNED');

  const profile = await db.candidateProfile.findUnique({ where: { userId } });
  if (!profile) throw E.notFound('NOT_FOUND');

  if (slot === 'PHOTO') {
    await db.candidateProfile.update({ where: { userId }, data: { photoMediaId: mediaId } });
  } else if (slot === 'CV') {
    await db.candidateProfile.update({ where: { userId }, data: { cvMediaId: mediaId } });
  } else {
    if (profile.certificateMediaIds.length >= 5) throw E.rule('VALIDATION_ERROR');
    const ids = [...new Set([...profile.certificateMediaIds, mediaId])];
    await db.candidateProfile.update({ where: { userId }, data: { certificateMediaIds: ids } });
  }
  // Mark asset as attached so orphan cleanup skips it
  await db.mediaAsset.update({ where: { id: mediaId }, data: { attachedAt: new Date() } });
  return { ok: true };
}

export async function removeCandidateDocument(userId: string, mediaId: string) {
  const profile = await db.candidateProfile.findUnique({ where: { userId } });
  if (!profile) throw E.notFound('NOT_FOUND');

  const updates: Record<string, unknown> = {};
  if (profile.photoMediaId === mediaId) updates.photoMediaId = null;
  if (profile.cvMediaId === mediaId) updates.cvMediaId = null;
  const certs = profile.certificateMediaIds.filter((id) => id !== mediaId);
  if (certs.length !== profile.certificateMediaIds.length) updates.certificateMediaIds = certs;

  if (Object.keys(updates).length === 0) throw E.notFound('NOT_FOUND');
  await db.candidateProfile.update({ where: { userId }, data: updates as never });

  // Delete asset only if no application still references it
  const refCount = await db.jobApplication.count({
    where: { candidateId: userId, documentMediaIds: { has: mediaId } },
  });
  if (refCount === 0) {
    const asset = await db.mediaAsset.findUnique({ where: { id: mediaId } });
    if (asset) {
      await storage.delete(asset.key, asset.isPrivate);
      await db.mediaAsset.delete({ where: { id: mediaId } });
    }
  }
  return { ok: true };
}

// ─── CV HTML ──────────────────────────────────────────────────────────────────

function esc(s: unknown): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export async function getCvHtml(userId: string, layout: string) {
  if (!['classic', 'modern', 'compact'].includes(layout)) throw E.badRequest('VALIDATION_ERROR');
  const profile = await db.candidateProfile.findUnique({ where: { userId } });
  if (!profile) throw E.notFound('NOT_FOUND');
  const user = await db.user.findUnique({ where: { id: userId }, select: { fullName: true, email: true, phone: true, language: true } });
  if (!user) throw E.notFound('NOT_FOUND');

  const isRtl = user.language === 'AR';
  const dir = isRtl ? 'rtl' : 'ltr';
  const edu = (profile.education as Array<Record<string, unknown>>);
  const exp = (profile.experience as Array<Record<string, unknown>>);
  const skills = profile.skills;

  return `<!DOCTYPE html><html dir="${dir}" lang="${isRtl ? 'ar' : 'en'}">
<head><meta charset="UTF-8"><title>${esc(user.fullName)}</title>
<style>body{font-family:sans-serif;margin:2rem;direction:${dir}}h1{font-size:1.5rem}h2{font-size:1.1rem;border-bottom:1px solid #ccc}ul{padding-left:1.2rem}</style>
</head><body>
<h1>${esc(user.fullName)}</h1>
<p>${esc(user.email ?? '')} ${esc(user.phone ?? '')}</p>
${profile.summary ? `<p>${esc(profile.summary)}</p>` : ''}
${edu.length ? `<h2>Education</h2><ul>${edu.map((e) => `<li>${esc(e.institution)} — ${esc(e.degree)} (${esc(e.from)}–${esc(e.to)})</li>`).join('')}</ul>` : ''}
${exp.length ? `<h2>Experience</h2><ul>${exp.map((e) => `<li>${esc(e.company)} — ${esc(e.title)} (${esc(e.from)}–${esc(e.to)})<br>${esc(e.description)}</li>`).join('')}</ul>` : ''}
${skills.length ? `<h2>Skills</h2><p>${skills.map(esc).join(', ')}</p>` : ''}
</body></html>`;
}

// ─── Apply to job ─────────────────────────────────────────────────────────────

export async function applyToJob(candidateId: string, listingId: string, input: {
  tier: 'QUICK' | 'FULL';
  quick?: { fullName: string; phone: string; email: string; city: string; summary?: string };
  documentMediaIds?: string[];
  answers?: Record<string, unknown>;
}) {
  const listing = await db.listing.findUnique({ where: { id: listingId } });
  if (!listing || listing.deletedAt || listing.status !== 'ACTIVE') throw E.notFound('LISTING_NOT_FOUND');
  if (listing.listingType !== 'JOB') throw E.notFound('LISTING_NOT_FOUND');
  if (listing.expiresAt && listing.expiresAt < new Date()) throw E.notFound('LISTING_NOT_FOUND');
  if (listing.ownerId === candidateId) throw E.rule('CANNOT_REQUEST_SELF');

  // Daily limit
  const dayAgo = new Date(Date.now() - 86400000);
  const dailyCount = await db.jobApplication.count({
    where: { candidateId, createdAt: { gte: dayAgo } },
  });
  const limit = await settings.get<number>('limits.applicationsPerDay', 20);
  if (dailyCount >= limit) throw E.tooMany('APPLICATION_LIMIT');

  // One per job
  const existing = await db.jobApplication.findUnique({ where: { listingId_candidateId: { listingId, candidateId } } });
  if (existing) throw E.conflict('ALREADY_APPLIED');

  let snapshot: Record<string, unknown> = {};
  let documentMediaIds: string[] = [];

  if (input.tier === 'QUICK') {
    if (!input.quick) throw E.badRequest('VALIDATION_ERROR');
    snapshot = { ...input.quick, tier: 'QUICK' };
  } else {
    const profile = await db.candidateProfile.findUnique({ where: { userId: candidateId } });
    if (!profile) throw E.badRequest('VALIDATION_ERROR');
    const user = await db.user.findUnique({ where: { id: candidateId }, select: { fullName: true, email: true, phone: true } });
    const hasContact = user?.email || user?.phone;
    const hasHistory = (profile.education as unknown[]).length > 0 || (profile.experience as unknown[]).length > 0;
    if (!user?.fullName || !hasContact || !hasHistory) throw E.badRequest('VALIDATION_ERROR');

    snapshot = {
      tier: 'FULL',
      fullName: user.fullName,
      email: user.email,
      phone: user.phone,
      city: profile.city,
      summary: profile.summary,
      education: profile.education,
      experience: profile.experience,
      skills: profile.skills,
      languages: profile.languages,
    };

    // Validate documentMediaIds are subset of candidate's own docs — reject foreign ones
    const allDocs = [profile.photoMediaId, profile.cvMediaId, ...profile.certificateMediaIds].filter(Boolean) as string[];
    const requested = input.documentMediaIds ?? [];
    for (const id of requested) {
      if (!allDocs.includes(id)) throw E.badRequest('MEDIA_NOT_OWNED');
    }
    documentMediaIds = requested;
  }

  const application = await db.jobApplication.create({
    data: {
      listingId,
      candidateId,
      tier: input.tier,
      snapshot: snapshot as never,
      documentMediaIds,
      answers: (input.answers ?? {}) as never,
      status: 'SUBMITTED',
    },
  });

  const user = await db.user.findUnique({ where: { id: candidateId }, select: { fullName: true } });
  notify(listing.ownerId, 'job_application', { name: user?.fullName ?? '', title: listing.title }, {
    dedupeKey: `job_application:${application.id}`,
    data: { applicationId: application.id, listingId },
  }).catch(() => {});

  return { id: application.id, status: application.status, tier: application.tier };
}

// ─── Employer: list applications ──────────────────────────────────────────────

function docRef(applicationId: string, mediaId: string): string {
  return createHash('sha256').update(applicationId + mediaId).digest('hex').slice(0, 12);
}

export async function listApplications(listingId: string, actorId: string, status?: string) {
  const listing = await db.listing.findUnique({ where: { id: listingId } });
  if (!listing) throw E.notFound('NOT_FOUND');

  const { businessRole } = await import('../business/permissions');
  const isOwner = listing.ownerId === actorId;
  const bizRole = listing.businessId ? await businessRole(actorId, listing.businessId) : null;
  if (!isOwner && !['OWNER', 'MANAGER', 'EDITOR'].includes(bizRole ?? '')) throw E.notFound('NOT_FOUND');

  const where = status ? { listingId, status } : { listingId };
  const apps = await db.jobApplication.findMany({ where, orderBy: { createdAt: 'desc' } });

  return apps.map((a) => ({
    id: a.id,
    tier: a.tier,
    status: a.status,
    snapshot: a.snapshot,
    documents: a.documentMediaIds.map((mid) => ({ ref: docRef(a.id, mid) })),
    answers: a.answers,
    viewedAt: a.viewedAt,
    createdAt: a.createdAt,
  }));
}

export async function getApplication(applicationId: string, actorId: string) {
  const app = await db.jobApplication.findUnique({ where: { id: applicationId } });
  if (!app) throw E.notFound('NOT_FOUND');

  const listing = await db.listing.findUnique({ where: { id: app.listingId } });
  if (!listing) throw E.notFound('NOT_FOUND');

  const { businessRole } = await import('../business/permissions');
  const isOwner = listing.ownerId === actorId;
  const bizRole = listing.businessId ? await businessRole(actorId, listing.businessId) : null;
  const isEmployer = isOwner || ['OWNER', 'MANAGER', 'EDITOR'].includes(bizRole ?? '');
  const isCandidate = app.candidateId === actorId;

  if (!isEmployer && !isCandidate) throw E.notFound('NOT_FOUND');

  // Mark viewed once
  let currentStatus = app.status;
  if (isEmployer && !app.viewedAt) {
    const newStatus = app.status === 'SUBMITTED' ? 'VIEWED' : app.status;
    await db.jobApplication.update({ where: { id: applicationId }, data: { viewedAt: new Date(), status: newStatus } });
    currentStatus = newStatus;
    notify(app.candidateId, 'application_viewed', {}, {
      dedupeKey: `application_viewed:${applicationId}`,
      data: { applicationId },
    }).catch(() => {});
  }

  return {
    id: app.id, tier: app.tier, status: currentStatus,
    snapshot: isEmployer ? app.snapshot : undefined,
    documents: isEmployer ? app.documentMediaIds.map((mid) => ({ ref: docRef(app.id, mid) })) : [],
    answers: app.answers, viewedAt: app.viewedAt, createdAt: app.createdAt,
    employerNotes: isEmployer ? app.employerNotes : undefined,
  };
}

export async function patchApplication(applicationId: string, actorId: string, status: string, notes?: string) {
  const app = await db.jobApplication.findUnique({ where: { id: applicationId } });
  if (!app) throw E.notFound('NOT_FOUND');

  const listing = await db.listing.findUnique({ where: { id: app.listingId } });
  if (!listing) throw E.notFound('NOT_FOUND');

  const { businessRole } = await import('../business/permissions');
  const isOwner = listing.ownerId === actorId;
  const bizRole = listing.businessId ? await businessRole(actorId, listing.businessId) : null;
  if (!isOwner && !['OWNER', 'MANAGER', 'EDITOR'].includes(bizRole ?? '')) throw E.notFound('NOT_FOUND');

  // Transition table
  const allowed: Record<string, string[]> = {
    SUBMITTED: ['VIEWED'],
    VIEWED: ['SHORTLISTED', 'REJECTED'],
    SHORTLISTED: ['INTERVIEW', 'REJECTED', 'HIRED'],
    INTERVIEW: ['REJECTED', 'HIRED'],
    REJECTED: [],
    HIRED: [],
    WITHDRAWN: [],
  };
  if (!allowed[app.status]?.includes(status)) throw E.conflict('INVALID_TRANSITION');

  await db.jobApplication.update({ where: { id: applicationId }, data: { status, employerNotes: notes } });

  notify(app.candidateId, 'application_status', { status }, {
    dedupeKey: `application_status:${applicationId}:${status}`,
    data: { applicationId, status },
  }).catch(() => {});

  return { id: applicationId, status };
}

export async function getApplicationDocument(applicationId: string, ref: string, actorId: string) {
  const app = await db.jobApplication.findUnique({ where: { id: applicationId } });
  if (!app || app.status === 'WITHDRAWN') throw E.notFound('NOT_FOUND');

  const listing = await db.listing.findUnique({ where: { id: app.listingId } });
  if (!listing || listing.ownerId !== actorId) throw E.notFound('NOT_FOUND');

  const mediaId = app.documentMediaIds.find((mid) => docRef(applicationId, mid) === ref);
  if (!mediaId) throw E.notFound('NOT_FOUND');

  const asset = await db.mediaAsset.findUnique({ where: { id: mediaId } });
  if (!asset) throw E.notFound('NOT_FOUND');

  db.analyticsEvent.create({
    data: { type: 'document_access', userId: actorId, props: { applicationId, mediaId } as never },
  }).catch(() => {});

  const { env } = await import('../../config/env');
  const expiresAt = Date.now() + 300 * 1000;
  const token = signMediaToken(mediaId, expiresAt, env.JWT_USER_SECRET);
  return { url: `${env.PUBLIC_API_URL}/media/private/${token}`, expiresInSec: 300 };
}

// ─── Candidate: my applications ───────────────────────────────────────────────

export async function myApplications(candidateId: string, cursor?: string, limit = 20) {
  const offset = cursor ? parseInt(Buffer.from(cursor, 'base64url').toString(), 10) : 0;
  const rows = await db.jobApplication.findMany({
    where: { candidateId },
    orderBy: { createdAt: 'desc' },
    skip: offset,
    take: limit + 1,
  });
  const { data, nextCursor, hasMore } = paginate(rows, limit, offset);
  const listingIds = [...new Set(data.map((a) => a.listingId))];
  const listings = await db.listing.findMany({ where: { id: { in: listingIds } }, select: { id: true, publicSeq: true, title: true, status: true } });
  const lMap = new Map(listings.map((l) => [l.id, l]));
  return {
    data: data.map((a) => {
      const l = lMap.get(a.listingId);
      return {
        id: a.id, status: a.status, tier: a.tier, createdAt: a.createdAt,
        job: l ? { id: l.id, readableId: `MARBOU-${String(l.publicSeq).padStart(5, '0')}`, title: l.title, status: l.status } : null,
      };
    }),
    nextCursor, hasMore,
  };
}

export async function withdrawApplication(applicationId: string, candidateId: string) {
  const app = await db.jobApplication.findUnique({ where: { id: applicationId } });
  if (!app || app.candidateId !== candidateId) throw E.notFound('NOT_FOUND');
  const terminal = ['REJECTED', 'HIRED', 'WITHDRAWN'];
  if (terminal.includes(app.status)) throw E.conflict('INVALID_TRANSITION');
  await db.jobApplication.update({ where: { id: applicationId }, data: { status: 'WITHDRAWN' } });

  const listing = await db.listing.findUnique({ where: { id: app.listingId }, select: { ownerId: true } });
  if (listing) {
    notify(listing.ownerId, 'application_withdrawn', {}, {
      dedupeKey: `application_withdrawn:${applicationId}`,
      data: { applicationId },
    }).catch(() => {});
  }
  return { ok: true };
}

// ─── CV build requests ────────────────────────────────────────────────────────

export async function createCvRequest(userId: string, payload: Record<string, unknown>) {
  const open = await db.cvBuildRequest.findFirst({ where: { userId, status: { in: ['PENDING', 'IN_PROGRESS'] } } });
  if (open) throw E.conflict('CV_REQUEST_OPEN');
  const req = await db.cvBuildRequest.create({ data: { userId, payload: payload as never, status: 'PENDING' } });
  return req;
}

export async function myCvRequests(userId: string) {
  return db.cvBuildRequest.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } });
}

export async function approveCvRequest(requestId: string, userId: string) {
  const req = await db.cvBuildRequest.findUnique({ where: { id: requestId } });
  if (!req || req.userId !== userId) throw E.notFound('NOT_FOUND');
  if (req.status !== 'DELIVERED') throw E.conflict('INVALID_TRANSITION');
  await db.cvBuildRequest.update({ where: { id: requestId }, data: { status: 'APPROVED' } });
  return { ok: true };
}

export async function revisionCvRequest(requestId: string, userId: string, note: string) {
  const req = await db.cvBuildRequest.findUnique({ where: { id: requestId } });
  if (!req || req.userId !== userId) throw E.notFound('NOT_FOUND');
  if (req.status !== 'DELIVERED') throw E.conflict('INVALID_TRANSITION');
  await db.cvBuildRequest.update({ where: { id: requestId }, data: { status: 'REVISION_REQUESTED', revisionNote: note } });
  return { ok: true };
}
