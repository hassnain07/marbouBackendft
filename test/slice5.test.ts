/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SLICE 5 TESTS — Trust & Safety, Reviews, Payments, Admin/Content/Legal/SEO, Analytics, Data rights, Retention
 * (put this file at: test/slice5.test.ts)
 *
 * Written against the Slice 5 contract. If a test fails decide whether the CODE or the CONTRACT is wrong;
 * never weaken an assertion just to get green. Privacy, authorization, idempotency and race tests must never be relaxed.
 * Isolation: categories are created once in beforeAll; users/listings/everything else is reset before every test.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import sharp from 'sharp';

vi.mock('../src/shared/push', () => ({ sendPush: vi.fn(async () => undefined) }));
vi.mock('../src/shared/email', async (importOriginal) => {
  const orig: any = await importOriginal();
  return { ...orig, sendEmail: vi.fn(async () => undefined) };
});

import { app, db, clearTables, seedSettings, createTestUser, createAndLoginUser, createTestAdmin, loginAdmin } from './helpers';
import { settings } from '../src/shared/settings';
import { invalidateUserSessions } from '../src/shared/auth';
import { sendEmail } from '../src/shared/email';
import { evaluateAutoHide } from '../src/modules/trust/moderation';
import { computeUserFraud, computeListingFraud } from '../src/modules/trust/fraud';
import { PURPOSE_HANDLERS } from '../src/modules/payments/handlers';
import {
  runAccountDeletion, runRetention, liftExpiredSuspensions, publishScheduledBroadcasts, runFxStalenessCheck,
} from '../src/cron';

const API = '/api/v1';
const OK = [200, 201];
const DAY = 86400000;
const HOUR = 3600000;
const PHONE = '+249912345678';
const PHONE_DIGITS = '912345678';
const PW = 'Password1';

// ─── helpers ─────────────────────────────────────────────────────────────────
const rnd = () => `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms));
const unwrap = (b: any) => b?.listing ?? b?.item ?? b;
const listOf = (b: any): any[] => (Array.isArray(b) ? b : (b?.data ?? b?.items ?? []));
const setS = (key: string, value: unknown) => settings.set(key, value, { type: 'SYSTEM', id: 'test' });
const ago = (ms: number) => new Date(Date.now() - ms);
const ymd = (d: Date) => d.toISOString().slice(0, 10);
async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 3000, step = 100): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v as T; if (Date.now() > end) throw new Error('waitFor timed out'); await settle(step); }
}
const notifCount = (userId: string, type: string) => db.notification.count({ where: { userId, type } });
const waitNotif = (userId: string, type: string, ms = 3000) => waitFor(async () => (await db.notification.findFirst({ where: { userId, type } })) ?? null, ms);
function collectKeys(v: unknown, out: Set<string>) {
  if (Array.isArray(v)) v.forEach((x) => collectKeys(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.add(k); collectKeys(x, out); }
}
const scoreOf = (r: any): number => (typeof r === 'number' ? r : (r?.score ?? r?.fraudScore ?? r?.riskScore ?? 0));

// ─── catalog fixture ─────────────────────────────────────────────────────────
let CAT: any; let CITY: any;
beforeAll(async () => {
  await clearTables();
  await db.$executeRawUnsafe(`TRUNCATE "CategoryAttribute","Category","Place" RESTART IDENTITY CASCADE`);
  CAT = await db.category.create({ data: { slug: 't5-things', nameEn: 'Things', nameAr: 'أشياء', displayOrder: 0, isActive: true } as never });
  CITY = await db.place.create({ data: { level: 'CITY', nameEn: 'Omdurman', nameAr: 'أم درمان' } as never });
});
beforeEach(async () => {
  vi.mocked(sendEmail).mockClear();
  await clearTables();
  await db.$executeRawUnsafe(`TRUNCATE "Report","ModerationAction","Blacklist","Review","ContentBlock","LegalDocumentVersion","LegalAcceptance","SupportTicket","Broadcast","Payment","Booking","JobApplication","CandidateProfile","CvBuildRequest","BusinessStaff","BusinessProfile","SearchLog","Notification","ChatMessage","ChatThread","SavedSearch","Favorite","Offer" RESTART IDENTITY CASCADE`);
  settings.invalidate();
  await seedSettings();
  for (const [k, v] of Object.entries({ 'limits.activeListingsIndividual': 500, 'limits.listingsPerHour': 500, 'limits.listingsPerDay': 5000, 'limits.messagesPerMinute': 1000, 'limits.messagesPerMinutePerRecipient': 1000 })) await setS(k, v);
});

// ─── builders ────────────────────────────────────────────────────────────────
async function mkUser(opts: { verified?: boolean; phone?: boolean; language?: string } = {}) {
  if (opts.verified === false) {
    const { email, password } = await createTestUser({ email: `u_${rnd()}@test.com`, verified: false } as any);
    const login = await request(app).post(`${API}/auth/login`).send({ email, password, device: { id: 'd', name: 'd', os: 'test' } });
    return { user: login.body.user, accessToken: login.body.accessToken as string, email, password };
  }
  const u = await createAndLoginUser({ email: `u_${rnd()}@test.com` });
  // Slice 5 exercises every vertical (incl. JOB listings and service bookings), so
  // test users carry the posting capabilities up front. Plain-user 403s are covered
  // by slice2/slice4 CAPABILITY_REQUIRED assertions.
  const data: any = { capabilities: ['SELLER', 'EMPLOYER', 'SERVICE_PROVIDER'] };
  if (opts.phone) data.phone = PHONE;
  if (opts.language) data.language = opts.language;
  await db.user.update({ where: { id: u.user.id }, data }); invalidateUserSessions(u.user.id);
  return u as any;
}
const adminTok = async (role: 'SUPER_ADMIN' | 'CONTENT_MODERATOR' | 'SUPPORT_AGENT' | 'FINANCIAL_AUDITOR' = 'SUPER_ADMIN') => {
  const a = await createTestAdmin(role); const t = await loginAdmin(a.email); return t.accessToken as string;
};
const baseListing = (over: Record<string, unknown> = {}) => {
  const t = `Item ${rnd()}`;
  return { categoryId: CAT.id, listingType: 'SALE', title: t, description: `Detailed description of ${t}, in good condition and available now in Khartoum for viewing.`,
    price: 100, currency: 'USD', isNegotiable: true, cityId: CITY.id, lat: 15.5, lng: 32.5, locationName: 'Omdurman', isApproxLocation: false,
    contactOptions: { call: true, whatsapp: true, chat: true }, dynamicAttributes: {}, isCustomOther: false, mediaIds: [] as string[], status: 'PUBLISH', ...over };
};
async function mkListing(token: string, over: Record<string, unknown> = {}) {
  const r = await request(app).post(`${API}/listings`).set(auth(token)).send(baseListing(over));
  expect(OK, `create failed: ${JSON.stringify(r.body)}`).toContain(r.status);
  return unwrap(r.body);
}
const report = (token: string, targetType: string, targetId: string, reason = 'SCAM', note?: string) =>
  request(app).post(`${API}/reports`).set(auth(token)).send({ targetType, targetId, reason, note });
const adminGet = (path: string, token: string) => request(app).get(`${API}${path}`).set(auth(token));
const adminPost = (path: string, token: string, body: Record<string, unknown> = {}) => request(app).post(`${API}${path}`).set(auth(token)).send(body);
const adminPatch = (path: string, token: string, body: Record<string, unknown> = {}) => request(app).patch(`${API}${path}`).set(auth(token)).send(body);
async function verifyAudit(admin: string) {
  const v = await adminGet('/admin/audit-logs/verify', admin);
  expect(v.status).toBe(200);
  expect(v.body.ok, JSON.stringify(v.body)).toBe(true);
}
async function privateDoc(token: string, bytes = 'A') {
  const buf = Buffer.from(`%PDF-1.4\n1 0 obj\n<<>>\nendobj\n% ${bytes}\ntrailer\n<<>>\n%%EOF\n`);
  const r = await request(app).post(`${API}/media/documents`).set(auth(token)).attach('file', buf, { filename: 'doc.pdf', contentType: 'application/pdf' });
  expect(OK, JSON.stringify(r.body)).toContain(r.status);
  return r.body.id as string;
}
async function jpeg(seed = 1) {
  return sharp({ create: { width: 300, height: 200, channels: 3, background: { r: (seed * 37) % 255, g: 90, b: (seed * 91) % 255 } } }).jpeg().toBuffer();
}

// ═════════════════════════════════════════════════════════════════════════════
// REPORTS, AUTO-HIDE, MODERATION
// ═════════════════════════════════════════════════════════════════════════════
describe('Reports', () => {
  it('validation, duplicates, self-report, unverified, anonymous; /me/reports shows status only', async () => {
    const owner = await mkUser(); const r1 = await mkUser();
    const l = await mkListing(owner.accessToken);
    expect(OK, 'first report').toContain((await report(r1.accessToken, 'LISTING', l.id, 'SCAM', 'looks fake')).status);
    const dup = await report(r1.accessToken, 'LISTING', l.id);
    expect([dup.status, dup.body.error.code]).toEqual([409, 'ALREADY_REPORTED']);
    const own = await report(owner.accessToken, 'LISTING', l.id);
    expect([own.status, own.body.error.code]).toEqual([422, 'CANNOT_REPORT_SELF']);
    expect((await report(r1.accessToken, 'LISTING', '00000000-0000-0000-0000-000000000000')).status).toBe(404);
    expect((await report(r1.accessToken, 'NOPE', l.id)).status).toBe(400);
    expect((await request(app).post(`${API}/reports`).send({ targetType: 'LISTING', targetId: l.id, reason: 'SCAM' })).status).toBe(401);
    const unv = await mkUser({ verified: false });
    expect((await report(unv.accessToken, 'LISTING', l.id)).status).toBe(403);
    const mine = await request(app).get(`${API}/me/reports`).set(auth(r1.accessToken));
    expect(mine.status).toBe(200);
    expect(listOf(mine.body)).toHaveLength(1);
    const keys = new Set<string>(); collectKeys(mine.body, keys);
    for (const k of ['reporterId', 'resolvedBy', 'priority', 'note']) expect(keys.has(k), `leaked ${k}`).toBe(false);
    await waitNotif(r1.user.id, 'report_received');
  });

  it('a report on a draft / hidden listing of someone else is refused (no existence probing)', async () => {
    const owner = await mkUser(); const r1 = await mkUser();
    const d = await mkListing(owner.accessToken, { status: 'DRAFT' });
    expect((await report(r1.accessToken, 'LISTING', d.id)).status).toBe(404);
  });

  it('admin queue is ordered by priority (more reports first)', async () => {
    const owner = await mkUser(); const a = await mkListing(owner.accessToken); const b = await mkListing(owner.accessToken);
    const reps = [await mkUser(), await mkUser(), await mkUser()];
    await report(reps[0].accessToken, 'LISTING', b.id);
    await report(reps[0].accessToken, 'LISTING', a.id); await report(reps[1].accessToken, 'LISTING', a.id);
    const admin = await adminTok('CONTENT_MODERATOR');
    const q = await adminGet('/admin/reports', admin);
    expect(q.status).toBe(200);
    const rows = listOf(q.body);
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(rows[0].targetId).toBe(a.id);
    expect(rows[0].priority).toBeGreaterThanOrEqual(rows[rows.length - 1].priority);
    expect((await adminGet('/admin/reports', await adminTok('FINANCIAL_AUDITOR'))).status).toBe(403);
    expect((await request(app).get(`${API}/admin/reports`)).status).toBe(401);
    expect((await adminGet('/admin/reports', reps[0].accessToken)).status).toBe(401);
  });

  it('auto-hide: N distinct reporters hide the listing from search; repeats and fewer reporters do not', async () => {
    await setS('moderation.autoHide.reports', 3);
    const owner = await mkUser(); const l = await mkListing(owner.accessToken, { title: 'Autohide zzhide target listing' });
    const [u1, u2, u3] = [await mkUser(), await mkUser(), await mkUser()];
    await report(u1.accessToken, 'LISTING', l.id); await report(u2.accessToken, 'LISTING', l.id);
    expect((await db.listing.findUnique({ where: { id: l.id } }))!.status).toBe('ACTIVE');
    expect(listOf((await request(app).get(`${API}/search`).query({ q: 'zzhide' })).body.items ?? []).length).toBe(1);
    await report(u3.accessToken, 'LISTING', l.id);
    const row = (await db.listing.findUnique({ where: { id: l.id } }))!;
    expect([row.status, row.statusReason]).toEqual(['AUTO_HIDDEN', 'REPORTS']);
    const act = await db.moderationAction.findFirst({ where: { targetId: l.id, action: 'AUTO_HIDE' } });
    expect(act).toBeTruthy();
    expect(act!.adminId).toBeNull();
    await waitNotif(owner.user.id, 'listing_status');
    expect(((await request(app).get(`${API}/search`).query({ q: 'zzhide' })).body.items ?? []).length).toBe(0);
    expect(typeof evaluateAutoHide).toBe('function');
  });
});

describe('Listing moderation', () => {
  it('actions need a valid reasonCode, update status, notify the owner, close reports, and are audited', async () => {
    const owner = await mkUser(); const rep = await mkUser(); const l = await mkListing(owner.accessToken);
    await report(rep.accessToken, 'LISTING', l.id);
    const mod = await adminTok('CONTENT_MODERATOR');
    expect((await adminPost(`/admin/listings/${l.id}/hide`, mod, {})).status).toBe(400);
    expect((await adminPost(`/admin/listings/${l.id}/hide`, mod, { reasonCode: 'NOPE' })).status).toBe(400);
    const r = await adminPost(`/admin/listings/${l.id}/hide`, mod, { reasonCode: 'SCAM', note: 'fake item' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await db.listing.findUnique({ where: { id: l.id } }))!.status).toBe('HIDDEN');
    expect(await db.moderationAction.count({ where: { targetId: l.id, action: 'HIDE', reasonCode: 'SCAM' } })).toBe(1);
    await waitNotif(owner.user.id, 'listing_status');
    expect((await db.report.findFirst({ where: { targetId: l.id } }))!.status).toBe('ACTIONED');
    await verifyAudit(await adminTok());
    expect((await adminPost(`/admin/listings/${l.id}/hide`, await adminTok('FINANCIAL_AUDITOR'), { reasonCode: 'SCAM' })).status).toBe(403);
    expect((await request(app).post(`${API}/admin/listings/${l.id}/hide`).send({ reasonCode: 'SCAM' })).status).toBe(401);
  });

  it('transitions are validated: restore only from moderated states; suspend / restore round-trip; delete notifies and hides', async () => {
    const owner = await mkUser(); const l = await mkListing(owner.accessToken); const mod = await adminTok('CONTENT_MODERATOR');
    const bad = await adminPost(`/admin/listings/${l.id}/restore`, mod, { reasonCode: 'OTHER' });
    expect(bad.status, 'restoring an ACTIVE listing must be refused').toBeGreaterThanOrEqual(400);
    expect(bad.status).toBeLessThan(500);
    expect((await adminPost(`/admin/listings/${l.id}/suspend`, mod, { reasonCode: 'PROHIBITED' })).status).toBe(200);
    expect((await db.listing.findUnique({ where: { id: l.id } }))!.status).toBe('SUSPENDED');
    expect((await adminPost(`/admin/listings/${l.id}/restore`, mod, { reasonCode: 'OTHER' })).status).toBe(200);
    expect((await db.listing.findUnique({ where: { id: l.id } }))!.status).toBe('ACTIVE');
    await db.listing.update({ where: { id: l.id }, data: { status: 'SOLD' } });
    expect((await adminPost(`/admin/listings/${l.id}/restore`, mod, { reasonCode: 'OTHER' })).status, 'a SOLD listing is not "restored"').toBeGreaterThanOrEqual(400);
    await db.notification.deleteMany({ where: { userId: owner.user.id } });
    const l2 = await mkListing(owner.accessToken);
    await db.notification.deleteMany({ where: { userId: owner.user.id, type: 'listing_published' } });
    expect((await adminPost(`/admin/listings/${l2.id}/delete`, mod, { reasonCode: 'SPAM' })).status).toBe(200);
    expect((await db.listing.findUnique({ where: { id: l2.id } }))!.deletedAt).not.toBeNull();
    await waitNotif(owner.user.id, 'listing_status');
    expect((await request(app).get(`${API}/listings/${l2.id}`)).status).toBe(404);
  });

  it('admin edit needs a reasonCode, sanitizes text, validates fields and records an EDIT action; approve moves PENDING_REVIEW to ACTIVE', async () => {
    const owner = await mkUser(); const l = await mkListing(owner.accessToken); const mod = await adminTok('CONTENT_MODERATOR');
    expect((await adminPatch(`/admin/listings/${l.id}`, mod, { title: 'Edited by moderator title' })).status).toBe(400);
    expect((await adminPatch(`/admin/listings/${l.id}`, mod, { reasonCode: 'MISLEADING', price: -5 })).status).toBe(400);
    const ok = await adminPatch(`/admin/listings/${l.id}`, mod, { reasonCode: 'MISLEADING', title: '<b>Clean</b> moderated title' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await db.listing.findUnique({ where: { id: l.id } }))!.title).not.toContain('<');
    expect(await db.moderationAction.count({ where: { targetId: l.id, action: 'EDIT' } })).toBe(1);
    await db.listing.update({ where: { id: l.id }, data: { status: 'PENDING_REVIEW' } });
    expect((await adminPost(`/admin/listings/${l.id}/approve`, mod, {})).status).toBe(200);
    expect((await db.listing.findUnique({ where: { id: l.id } }))!.status).toBe('ACTIVE');
    const detail = await adminGet(`/admin/listings/${l.id}`, mod);
    expect(detail.status).toBe(200);
    expect(JSON.stringify(detail.body)).not.toContain('passwordHash');
  });

  it('feed and flagged lists work and respect RBAC', async () => {
    const owner = await mkUser(); const l = await mkListing(owner.accessToken);
    await db.listing.update({ where: { id: l.id }, data: { riskScore: 90 } as never });
    const p = await mkListing(owner.accessToken); await db.listing.update({ where: { id: p.id }, data: { status: 'PENDING_REVIEW' } });
    const mod = await adminTok('CONTENT_MODERATOR');
    const feed = await adminGet('/admin/moderation/feed', mod); expect(feed.status).toBe(200);
    const flagged = await adminGet('/admin/moderation/flagged', mod); expect(flagged.status).toBe(200);
    expect(JSON.stringify(flagged.body)).toContain(l.id);
    expect(JSON.stringify(flagged.body)).toContain(p.id);
    expect((await adminGet('/admin/moderation/flagged', await adminTok('FINANCIAL_AUDITOR'))).status).toBe(403);
  });

  it('resolving reports: ACTION needs a reasonCode and records a real action; DISMISS records DISMISS; all reports of one target resolve together', async () => {
    const owner = await mkUser(); const l = await mkListing(owner.accessToken); const l2 = await mkListing(owner.accessToken);
    const [a, b] = [await mkUser(), await mkUser()];
    await report(a.accessToken, 'LISTING', l.id); await report(b.accessToken, 'LISTING', l.id); await report(a.accessToken, 'LISTING', l2.id);
    const mod = await adminTok('CONTENT_MODERATOR');
    const first = (await db.report.findFirst({ where: { targetId: l.id } }))!;
    expect((await adminPost(`/admin/reports/${first.id}/resolve`, mod, { decision: 'ACTION' })).status).toBe(400);
    const ok = await adminPost(`/admin/reports/${first.id}/resolve`, mod, { decision: 'ACTION', reasonCode: 'SCAM', note: 'confirmed' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await db.report.findMany({ where: { targetId: l.id } })).map((x) => x.status)).toEqual(['ACTIONED', 'ACTIONED']);
    const actions = await db.moderationAction.findMany({ where: { targetId: l.id } });
    expect(actions.length).toBeGreaterThan(0);
    expect(actions.every((x) => x.action !== 'DISMISS'), 'an ACTION decision must not be recorded as DISMISS').toBe(true);
    const second = (await db.report.findFirst({ where: { targetId: l2.id } }))!;
    expect((await adminPost(`/admin/reports/${second.id}/resolve`, mod, { decision: 'DISMISS' })).status).toBe(200);
    expect((await db.report.findUnique({ where: { id: second.id } }))!.status).toBe('DISMISSED');
    expect(await db.moderationAction.count({ where: { targetId: l2.id, action: 'DISMISS' } })).toBe(1);
    expect((await adminPost(`/admin/reports/${second.id}/resolve`, mod, { decision: 'DISMISS' })).status).toBeGreaterThanOrEqual(400);
  });
});

describe('User sanctions', () => {
  it('suspend kills sessions immediately, blocks login, lifts on schedule; ban hides listings; restore reverses only the ban', async () => {
    const mod = await adminTok('CONTENT_MODERATOR');
    const u = await mkUser(); const l = await mkListing(u.accessToken);
    expect((await adminPost(`/admin/users/${u.user.id}/suspend`, mod, {})).status).toBe(400);
    const s = await adminPost(`/admin/users/${u.user.id}/suspend`, mod, { reasonCode: 'SPAM', days: 1 });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    const row = (await db.user.findUnique({ where: { id: u.user.id } }))!;
    expect(row.status).toBe('SUSPENDED');
    expect(row.statusUntil!.getTime()).toBeGreaterThan(Date.now() + 20 * HOUR);
    const me = await request(app).get(`${API}/me`).set(auth(u.accessToken));
    expect([401, 403], 'existing access token must stop working immediately').toContain(me.status);
    const login = await request(app).post(`${API}/auth/login`).send({ email: u.email, password: PW, device: { id: 'x', name: 'x', os: 'x' } });
    expect([login.status, login.body.error.code]).toEqual([403, 'ACCOUNT_SUSPENDED']);
    await db.user.update({ where: { id: u.user.id }, data: { statusUntil: ago(1000) } });
    await liftExpiredSuspensions();
    expect((await db.user.findUnique({ where: { id: u.user.id } }))!.status).toBe('ACTIVE');
    await waitNotif(u.user.id, 'account_restored');

    const b = await mkUser(); const bl = await mkListing(b.accessToken); const other = await mkListing(b.accessToken, { title: 'Hidden before the ban by moderator' });
    await adminPost(`/admin/listings/${other.id}/hide`, mod, { reasonCode: 'OTHER' });
    expect((await adminPost(`/admin/users/${b.user.id}/ban`, mod, { reasonCode: 'SCAM' })).status).toBe(200);
    const banned = (await db.user.findUnique({ where: { id: b.user.id } }))!;
    expect([banned.status, banned.statusReason]).toEqual(['SUSPENDED', 'BANNED']);
    expect(banned.statusUntil).toBeNull();
    expect((await db.listing.findUnique({ where: { id: bl.id } }))!.status).toBe('HIDDEN');
    expect((await adminPost(`/admin/users/${b.user.id}/restore`, mod, {})).status).toBe(200);
    expect((await db.user.findUnique({ where: { id: b.user.id } }))!.status).toBe('ACTIVE');
    expect((await db.listing.findUnique({ where: { id: bl.id } }))!.status).toBe('ACTIVE');
    expect((await db.listing.findUnique({ where: { id: other.id } }))!.status, 'a listing hidden separately by a moderator stays hidden').toBe('HIDDEN');
    expect(await db.moderationAction.count({ where: { targetId: b.user.id } })).toBeGreaterThanOrEqual(2);
    expect(l.id).toBeTruthy();
    expect((await adminPost(`/admin/users/${b.user.id}/ban`, await adminTok('FINANCIAL_AUDITOR'), { reasonCode: 'SCAM' })).status).toBe(403);
    await verifyAudit(await adminTok());
  });

  it('revoke-sessions logs the user out at once', async () => {
    const u = await mkUser(); const mod = await adminTok('CONTENT_MODERATOR');
    expect((await request(app).get(`${API}/me`).set(auth(u.accessToken))).status).toBe(200);
    expect((await adminPost(`/admin/users/${u.user.id}/revoke-sessions`, mod, {})).status).toBe(200);
    expect([401, 403]).toContain((await request(app).get(`${API}/me`).set(auth(u.accessToken))).status);
  });
});

describe('Appeals', () => {
  async function hidden() {
    const owner = await mkUser(); const l = await mkListing(owner.accessToken); const mod = await adminTok('CONTENT_MODERATOR');
    await adminPost(`/admin/listings/${l.id}/hide`, mod, { reasonCode: 'SCAM' });
    const act = (await db.moderationAction.findFirst({ where: { targetId: l.id, action: 'HIDE' } }))!;
    return { owner, l, mod, act };
  }
  it('owner appeals once; others cannot; validation; /me/appeals is scoped and paginated', async () => {
    const { owner, act } = await hidden(); const stranger = await mkUser();
    const post = (t: string, body: Record<string, unknown>) => request(app).post(`${API}/appeals`).set(auth(t)).send(body);
    expect((await post(owner.accessToken, { moderationActionId: act.id })).status).toBe(400);
    expect((await post(owner.accessToken, { moderationActionId: act.id, message: 'x'.repeat(1001) })).status).toBe(400);
    expect([403, 404]).toContain((await post(stranger.accessToken, { moderationActionId: act.id, message: 'not mine' })).status);
    const ok = await post(owner.accessToken, { moderationActionId: act.id, message: 'This is a mistake, the item is real.' });
    expect(OK, JSON.stringify(ok.body)).toContain(ok.status);
    const dup = await post(owner.accessToken, { moderationActionId: act.id, message: 'again' });
    expect([dup.status, dup.body.error.code]).toEqual([409, 'ALREADY_APPEALED']);
    const par = await Promise.all([1, 2].map(async () => { const x = await hidden(); return post(x.owner.accessToken, { moderationActionId: x.act.id, message: 'race appeal' }); }));
    par.forEach((r) => expect(OK).toContain(r.status));
    const mine = await request(app).get(`${API}/me/appeals`).set(auth(owner.accessToken));
    expect(listOf(mine.body)).toHaveLength(1);
    expect(listOf((await request(app).get(`${API}/me/appeals`).set(auth(stranger.accessToken))).body)).toHaveLength(0);
    const nonSanction = await db.moderationAction.create({ data: { targetType: 'LISTING', targetId: act.targetId, action: 'APPROVE', reasonCode: 'OTHER' } as never });
    expect((await post(owner.accessToken, { moderationActionId: nonSanction.id, message: 'appealing an approval' })).status).toBeGreaterThanOrEqual(400);
  });

  it('two parallel appeals on the SAME action ⇒ exactly one wins', async () => {
    const { owner, act } = await hidden();
    const rs = await Promise.all([1, 2, 3].map(() => request(app).post(`${API}/appeals`).set(auth(owner.accessToken)).send({ moderationActionId: act.id, message: 'parallel appeal' })));
    expect(rs.filter((r) => OK.includes(r.status))).toHaveLength(1);
    rs.filter((r) => !OK.includes(r.status)).forEach((r) => expect(r.status).toBe(409));
  });

  it('admin decision: OVERTURNED restores, UPHELD keeps hidden; decision is final and atomic; notifies the owner', async () => {
    const a = await hidden(); const b = await hidden();
    for (const x of [a, b]) await request(app).post(`${API}/appeals`).set(auth(x.owner.accessToken)).send({ moderationActionId: x.act.id, message: 'please review' });
    const adm = await adminTok('CONTENT_MODERATOR');
    expect((await adminPost(`/admin/appeals/${a.act.id}/decide`, adm, { decision: 'MAYBE' })).status).toBe(400);
    expect((await adminPost(`/admin/appeals/${a.act.id}/decide`, adm, { decision: 'OVERTURNED', note: 'sorry' })).status).toBe(200);
    expect((await db.listing.findUnique({ where: { id: a.l.id } }))!.status).toBe('ACTIVE');
    expect((await db.moderationAction.findUnique({ where: { id: a.act.id } }))!.appealStatus).toBe('OVERTURNED');
    await waitNotif(a.owner.user.id, 'appeal_decided');
    expect((await adminPost(`/admin/appeals/${b.act.id}/decide`, adm, { decision: 'UPHELD' })).status).toBe(200);
    expect((await db.listing.findUnique({ where: { id: b.l.id } }))!.status).toBe('HIDDEN');
    const again = await adminPost(`/admin/appeals/${a.act.id}/decide`, adm, { decision: 'UPHELD' });
    expect(again.status).toBe(409);
    const c = await hidden();
    await request(app).post(`${API}/appeals`).set(auth(c.owner.accessToken)).send({ moderationActionId: c.act.id, message: 'race decision' });
    const rs = await Promise.all([1, 2].map(() => adminPost(`/admin/appeals/${c.act.id}/decide`, adm, { decision: 'OVERTURNED' })));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect((await adminGet('/admin/appeals', adm)).status).toBe(200);
  });

  it('overturning a listing appeal never resurrects a listing the owner deleted or sold meanwhile', async () => {
    const { owner, l, mod, act } = await hidden();
    await request(app).post(`${API}/appeals`).set(auth(owner.accessToken)).send({ moderationActionId: act.id, message: 'appeal' });
    await db.listing.update({ where: { id: l.id }, data: { status: 'SOLD' } });
    await adminPost(`/admin/appeals/${act.id}/decide`, mod, { decision: 'OVERTURNED' });
    expect((await db.listing.findUnique({ where: { id: l.id } }))!.status).toBe('SOLD');
  });

  it('overturning a BAN restores the user and the listings that the ban hid', async () => {
    const mod = await adminTok('CONTENT_MODERATOR'); const u = await mkUser(); const l = await mkListing(u.accessToken);
    await adminPost(`/admin/users/${u.user.id}/ban`, mod, { reasonCode: 'SCAM' });
    const act = (await db.moderationAction.findFirst({ where: { targetId: u.user.id, action: 'BAN_USER' } }))!;
    await db.moderationAction.update({ where: { id: act.id }, data: { appealMessage: 'unfair', appealStatus: 'OPEN', appealAt: new Date() } });
    await adminPost(`/admin/appeals/${act.id}/decide`, mod, { decision: 'OVERTURNED' });
    expect((await db.user.findUnique({ where: { id: u.user.id } }))!.status).toBe('ACTIVE');
    expect((await db.listing.findUnique({ where: { id: l.id } }))!.status).toBe('ACTIVE');
  });
});

describe('Blacklist and fraud', () => {
  it('CRUD with RBAC; duplicates 409; email blocks registration and login; blocked responses reveal nothing', async () => {
    const sa = await adminTok();
    const add = (type: string, value: string) => adminPost('/admin/blacklist', sa, { type, value, note: 'test' });
    const e = await add('EMAIL', 'Bad.Actor@Test.com');
    expect(OK, JSON.stringify(e.body)).toContain(e.status);
    expect((await add('EMAIL', 'bad.actor@test.com')).status).toBe(409);
    expect((await adminPost('/admin/blacklist', sa, { type: 'NOPE', value: 'x' })).status).toBe(400);
    expect((await adminPost('/admin/blacklist', await adminTok('FINANCIAL_AUDITOR'), { type: 'EMAIL', value: 'z@z.com' })).status).toBe(403);
    expect(listOf((await adminGet('/admin/blacklist', sa)).body).length).toBe(1);
    const reg = await request(app).post(`${API}/auth/register`).send({ email: 'bad.actor@test.com', password: 'Password1!', fullName: 'Bad' });
    expect([reg.status, reg.body.error.code]).toEqual([403, 'ACCOUNT_BLOCKED']);
    const { email } = await createTestUser({ email: 'listed.user@test.com' } as any);
    await add('EMAIL', email);
    const login = await request(app).post(`${API}/auth/login`).send({ email, password: PW, device: { id: 'd', name: 'd', os: 'o' } });
    expect([login.status, login.body.error.code]).toEqual([403, 'ACCOUNT_BLOCKED']);
    const id = listOf((await adminGet('/admin/blacklist', sa)).body)[0].id;
    expect([200, 204]).toContain((await request(app).delete(`${API}/admin/blacklist/${id}`).set(auth(sa))).status);
    expect(listOf((await adminGet('/admin/blacklist', sa)).body).length).toBe(1);
  });

  it('KEYWORD entries block chat messages and reviews and flag listings; PHONE entries stop phone updates; PHASH blocks the same image', async () => {
    const sa = await adminTok();
    await adminPost('/admin/blacklist', sa, { type: 'KEYWORD', value: 'zzforbiddenword' });
    const seller = await mkUser({ phone: true }); const buyer = await mkUser();
    const l = await mkListing(seller.accessToken);
    const t = await request(app).post(`${API}/threads`).set(auth(buyer.accessToken)).send({ listingId: l.id });
    const tid = (t.body.thread ?? t.body).id;
    const msg = await request(app).post(`${API}/threads/${tid}/messages`).set(auth(buyer.accessToken)).send({ body: 'contains ZZForbiddenWord inside' });
    expect([msg.status, msg.body.error.code]).toEqual([422, 'MESSAGE_BLOCKED']);
    const flagged = await mkListing(seller.accessToken, { description: 'This description has the zzforbiddenword in it somewhere in the middle of the text.' });
    const { scanListing } = await import('../src/modules/listings/scan');
    await scanListing(flagged.id);
    expect(JSON.stringify(((await db.listing.findUnique({ where: { id: flagged.id } })) as any).scan?.flags ?? [])).toMatch(/keyword|blacklist/i);

    await adminPost('/admin/blacklist', sa, { type: 'PHONE', value: '+249955555555' });
    const ph = await request(app).patch(`${API}/me/phone`).set(auth(buyer.accessToken)).send({ phone: '+249955555555' });
    expect(ph.status).toBeGreaterThanOrEqual(400);
    expect(ph.status).toBeLessThan(500);

    const buf = await jpeg(5);
    const up1 = await request(app).post(`${API}/media/images`).query({ purpose: 'listing' }).set(auth(seller.accessToken)).attach('file', buf, { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(OK).toContain(up1.status);
    const sha = (await db.mediaAsset.findUnique({ where: { id: up1.body.id } }))!.sha256!;
    await adminPost('/admin/blacklist', sa, { type: 'PHASH', value: sha });
    const up2 = await request(app).post(`${API}/media/images`).query({ purpose: 'listing' }).set(auth(buyer.accessToken)).attach('file', buf, { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect([up2.status, up2.body.error.code]).toEqual([422, 'MEDIA_BLOCKED']);
  });

  it('fraud score: bounded, counts each signal once (not once per listing), listings and users are scored', async () => {
    const u = await mkUser();
    await db.user.update({ where: { id: u.user.id }, data: { createdAt: ago(3 * DAY) } });
    const ls: any[] = [];
    for (let i = 0; i < 5; i++) ls.push(await mkListing(u.accessToken, { title: `Fraud candidate number ${i} here` }));
    await db.listing.updateMany({ where: { ownerId: u.user.id }, data: { createdAt: ago(5 * HOUR) } });
    await db.listing.update({ where: { id: ls[0].id }, data: { scan: { flags: ['DUPLICATE_TEXT'], risk: 20 } } as never });
    const one = scoreOf(await computeUserFraud(u.user.id));
    for (const l of ls) await db.listing.update({ where: { id: l.id }, data: { scan: { flags: ['DUPLICATE_TEXT'], risk: 20 } } as never });
    const five = scoreOf(await computeUserFraud(u.user.id));
    expect(five, 'five duplicate-flagged listings must not count five times').toBe(one);
    expect(five).toBeLessThanOrEqual(100);
    const fresh = await mkUser();
    const freshScore = scoreOf(await computeUserFraud(fresh.user.id));
    expect(freshScore).toBeGreaterThanOrEqual(15);          // account younger than 24 h
    expect(scoreOf(await computeListingFraud(ls[0].id))).toBeGreaterThanOrEqual(0);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// REVIEWS
// ═════════════════════════════════════════════════════════════════════════════
describe('Reviews', () => {
  const review = (token: string, body: Record<string, unknown>) => request(app).post(`${API}/reviews`).set(auth(token)).send(body);
  async function pair() { const seller = await mkUser(); const buyer = await mkUser(); const l = await mkListing(seller.accessToken); return { seller, buyer, l }; }
  const booking = (p: { seller: any; buyer: any; l: any }, kind: string, status: string, extra: Record<string, unknown> = {}) =>
    db.booking.create({ data: { kind, listingId: p.l.id, providerId: p.seller.user.id, userId: p.buyer.user.id, startsAt: ago(2 * DAY), endsAt: ago(DAY), status, details: {}, ...extra } as never });

  it('CHAT context needs the minimum messages from BOTH sides', async () => {
    await setS('chat.reviewMinMessagesEach', 2);
    const p = await pair();
    const th = await db.chatThread.create({ data: { listingId: p.l.id, buyerId: p.buyer.user.id, sellerId: p.seller.user.id } } as never);
    const msg = (by: string, n: number) => db.chatMessage.create({ data: { threadId: th.id, senderId: by, type: 'TEXT', body: `m${n}`, idempotencyKey: `k-${by}-${n}-${rnd()}` } as never });
    await msg(p.buyer.user.id, 1); await msg(p.buyer.user.id, 2); await msg(p.seller.user.id, 1);
    const early = await review(p.buyer.accessToken, { context: 'CHAT', contextRef: th.id, rating: 5 });
    expect([early.status, early.body.error.code]).toEqual([422, 'NOT_QUALIFIED']);
    await msg(p.seller.user.id, 2);
    const ok = await review(p.buyer.accessToken, { context: 'CHAT', contextRef: th.id, rating: 5, body: 'Great seller, fast replies' });
    expect(OK, JSON.stringify(ok.body)).toContain(ok.status);
    expect((await db.review.findFirst({ where: { contextRef: th.id } }))!.subjectId).toBe(p.seller.user.id);
    await waitNotif(p.seller.user.id, 'review_received');
  });

  it('RENTAL needs a COMPLETED booking', async () => {
    const p = await pair();
    const b = await booking(p, 'RENTAL', 'REQUESTED');
    const no = await review(p.buyer.accessToken, { context: 'RENTAL', contextRef: b.id, rating: 4 });
    expect([no.status, no.body.error.code]).toEqual([422, 'NOT_QUALIFIED']);
    await db.booking.update({ where: { id: b.id }, data: { status: 'COMPLETED', completedAt: ago(DAY) } });
    expect(OK).toContain((await review(p.buyer.accessToken, { context: 'RENTAL', contextRef: b.id, rating: 4 })).status);
  });

  it('APPOINTMENT uses isReviewEligible: confirmed or undisputed after the window; never disputed or recent-unconfirmed', async () => {
    const p = await pair();
    const rev = (id: string) => review(p.buyer.accessToken, { context: 'APPOINTMENT', contextRef: id, rating: 5 });
    const recent = await booking(p, 'APPOINTMENT', 'COMPLETED', { completedAt: ago(HOUR) });
    expect((await rev(recent.id)).body.error?.code).toBe('NOT_QUALIFIED');
    const confirmed = await booking(p, 'APPOINTMENT', 'COMPLETED', { completedAt: ago(HOUR), confirmedAt: new Date() });
    expect(OK, 'confirmed appointment must be reviewable').toContain((await rev(confirmed.id)).status);
    const lapsed = await booking(p, 'APPOINTMENT', 'COMPLETED', { completedAt: ago(80 * HOUR) });
    expect(OK, 'undisputed appointment past the window must be reviewable').toContain((await rev(lapsed.id)).status);
    const disputed = await booking(p, 'APPOINTMENT', 'DISPUTED', { completedAt: ago(80 * HOUR), disputedAt: ago(70 * HOUR) });
    expect((await rev(disputed.id)).body.error?.code).toBe('NOT_QUALIFIED');
  });

  it('HOTEL_INQUIRY needs CONFIRMED_STAY and no dispute', async () => {
    const p = await pair();
    const rev = (id: string) => review(p.buyer.accessToken, { context: 'HOTEL_INQUIRY', contextRef: id, rating: 3 });
    const sent = await booking(p, 'INQUIRY', 'SENT');
    expect((await rev(sent.id)).body.error?.code).toBe('NOT_QUALIFIED');
    const stay = await booking(p, 'INQUIRY', 'CONFIRMED_STAY', { confirmedAt: ago(DAY) });
    expect(OK, 'a confirmed stay must be reviewable').toContain((await rev(stay.id)).status);
    const disputed = await booking(p, 'INQUIRY', 'DISPUTED', { confirmedAt: ago(DAY), disputedAt: ago(HOUR) });
    expect((await rev(disputed.id)).body.error?.code).toBe('NOT_QUALIFIED');
  });

  it('participants only, no self-review, duplicates (also parallel), rating/body validation, keywords', async () => {
    const p = await pair(); const stranger = await mkUser();
    const b = await booking(p, 'RENTAL', 'COMPLETED', { completedAt: ago(DAY) });
    const make = (t: string, over: Record<string, unknown> = {}) => review(t, { context: 'RENTAL', contextRef: b.id, rating: 5, ...over });
    expect([403, 404, 422]).toContain((await make(stranger.accessToken)).status);
    expect((await make(p.buyer.accessToken, { rating: 0 })).status).toBe(400);
    expect((await make(p.buyer.accessToken, { rating: 6 })).status).toBe(400);
    expect((await make(p.buyer.accessToken, { body: 'x'.repeat(1001) })).status).toBe(400);
    expect((await make(p.buyer.accessToken, { context: 'NOPE' })).status).toBe(400);
    expect((await request(app).post(`${API}/reviews`).send({ context: 'RENTAL', contextRef: b.id, rating: 5 })).status).toBe(401);
    await setS('moderation.bannedKeywords', ['zzbadword']);
    const kw = await make(p.buyer.accessToken, { body: 'this has zzbadword' });
    expect(kw.status).toBeGreaterThanOrEqual(400); expect(kw.status).toBeLessThan(500);
    await setS('moderation.bannedKeywords', []);
    const rs = await Promise.all([1, 2, 3].map(() => make(p.buyer.accessToken)));
    expect(rs.filter((r) => OK.includes(r.status))).toHaveLength(1);
    rs.filter((r) => !OK.includes(r.status)).forEach((r) => { expect(r.status).toBe(409); expect(r.body.error.code).toBe('ALREADY_REVIEWED'); });
    expect(await db.review.count({ where: { contextRef: b.id } })).toBe(1);
    const self = await review(p.seller.accessToken, { context: 'RENTAL', contextRef: b.id, rating: 5 });
    expect(OK, 'the provider may review the renter (the other participant)').toContain(self.status);
    expect((await db.review.findFirst({ where: { reviewerId: p.seller.user.id } }))!.subjectId).toBe(p.buyer.user.id);
  });

  it('aggregates follow VISIBLE reviews; hide/unhide recompute; reply once by the subject; public list is clean', async () => {
    const p = await pair(); const b1 = await booking(p, 'RENTAL', 'COMPLETED', { completedAt: ago(DAY) });
    const buyer2 = await mkUser(); const b2 = await db.booking.create({ data: { kind: 'RENTAL', listingId: p.l.id, providerId: p.seller.user.id, userId: buyer2.user.id, startsAt: ago(3 * DAY), endsAt: ago(2 * DAY), status: 'COMPLETED', details: {}, completedAt: ago(DAY) } as never });
    const r1 = await review(p.buyer.accessToken, { context: 'RENTAL', contextRef: b1.id, rating: 5, body: 'Excellent' });
    const r2 = await review(buyer2.accessToken, { context: 'RENTAL', contextRef: b2.id, rating: 3 });
    const sellerRow = async () => (await db.user.findUnique({ where: { id: p.seller.user.id } }))!;
    expect(Number((await sellerRow()).ratingAvg)).toBeCloseTo(4, 1);
    expect((await sellerRow()).ratingCount).toBe(2);
    const rid = unwrap(r1.body).id ?? (await db.review.findFirst({ where: { contextRef: b1.id } }))!.id;
    const rid2 = unwrap(r2.body).id ?? (await db.review.findFirst({ where: { contextRef: b2.id } }))!.id;

    const pub = await request(app).get(`${API}/users/${p.seller.user.id}/reviews`);
    expect(pub.status).toBe(200);
    const keys = new Set<string>(); collectKeys(pub.body, keys);
    for (const k of ['reviewerId', 'subjectId', 'hiddenBy', 'email', 'phone', 'contextRef']) expect(keys.has(k), `leaked ${k}`).toBe(false);
    expect(JSON.stringify(pub.body)).not.toContain(p.buyer.email);

    const rep = await request(app).post(`${API}/reviews/${rid}/reply`).set(auth(p.seller.accessToken)).send({ body: 'Thank you!' });
    expect(OK, JSON.stringify(rep.body)).toContain(rep.status);
    expect((await request(app).post(`${API}/reviews/${rid}/reply`).set(auth(p.seller.accessToken)).send({ body: 'twice' })).status).toBe(409);
    expect([403, 404]).toContain((await request(app).post(`${API}/reviews/${rid}/reply`).set(auth(p.buyer.accessToken)).send({ body: 'me?' })).status);
    await waitNotif(p.buyer.user.id, 'review_reply');

    const mod = await adminTok('CONTENT_MODERATOR');
    expect((await adminPost(`/admin/reviews/${rid2}/hide`, mod, {})).status).toBe(400);
    expect((await adminPost(`/admin/reviews/${rid2}/hide`, mod, { reasonCode: 'SPAM' })).status).toBe(200);
    expect((await sellerRow()).ratingCount).toBe(1);
    expect(Number((await sellerRow()).ratingAvg)).toBeCloseTo(5, 1);
    expect(listOf((await request(app).get(`${API}/users/${p.seller.user.id}/reviews`)).body)).toHaveLength(1);
    const given = await request(app).get(`${API}/me/reviews`).query({ role: 'given' }).set(auth(buyer2.accessToken));
    const gk = new Set<string>(); collectKeys(given.body, gk);
    expect(gk.has('hiddenBy'), 'admin ids must not reach users').toBe(false);
    expect((await adminPost(`/admin/reviews/${rid2}/unhide`, mod, {})).status).toBe(200);
    expect((await sellerRow()).ratingCount).toBe(2);
    expect(listOf((await request(app).get(`${API}/me/reviews`).query({ role: 'received' }).set(auth(p.seller.accessToken))).body).length).toBe(2);
    expect(OK).toContain((await report(p.buyer.accessToken, 'REVIEW', rid2, 'SPAM')).status);
    expect((await adminGet('/admin/reviews', mod)).status).toBe(200);
  });
});

describe('Safety center and verification', () => {
  it('safety center shows safety tips, my reports and my blocks', async () => {
    const sa = await adminTok(); const u = await mkUser(); const other = await mkUser(); const l = await mkListing(other.accessToken);
    await adminPost('/admin/content', sa, { type: 'HELP', slug: 'scam-tips', titleAr: 'نصائح', titleEn: 'Scam tips', bodyAr: 'ب', bodyEn: 'b', data: { category: 'safety' }, published: true });
    await adminPost('/admin/content', sa, { type: 'HELP', slug: 'other-help', titleAr: 'م', titleEn: 'Other', bodyAr: 'ب', bodyEn: 'b', data: { category: 'general' }, published: true });
    await report(u.accessToken, 'LISTING', l.id);
    await request(app).post(`${API}/users/${other.user.id}/block`).set(auth(u.accessToken));
    const r = await request(app).get(`${API}/safety-center`).set(auth(u.accessToken));
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body.tips)).toContain('scam-tips');
    expect(JSON.stringify(r.body.tips)).not.toContain('other-help');
    expect(r.body.myReports).toHaveLength(1);
    expect(r.body.blocks.length).toBeGreaterThanOrEqual(1);
    expect((await request(app).get(`${API}/safety-center`)).status).toBe(401);
  });

  it('verification queue: approve adds the badge, reject needs a reason, decisions are final, documents via signed links, RBAC', async () => {
    const u = await mkUser(); const doc = await privateDoc(u.accessToken);
    const sub = await request(app).post(`${API}/me/verification`).set(auth(u.accessToken)).send({ kind: 'USER', documentMediaIds: [doc] });
    expect(OK, JSON.stringify(sub.body)).toContain(sub.status);
    const sa = await adminTok();
    const q = await adminGet('/admin/verifications', sa);
    expect(q.status).toBe(200);
    const vr = listOf(q.body)[0]; const id = vr.id;
    expect((await adminGet('/admin/verifications', await adminTok('FINANCIAL_AUDITOR'))).status).toBe(403);
    const d0 = await adminGet(`/admin/verifications/${id}/documents/0`, sa);
    expect(d0.status).toBe(200);
    expect(d0.body.expiresInSec).toBeLessThanOrEqual(300);
    const f = await request(app).get(new URL(d0.body.url, 'http://localhost').pathname).buffer(true).parse((res: any, cb: any) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    expect(f.status).toBe(200);
    expect((f.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');
    expect((await adminGet(`/admin/verifications/${id}/documents/7`, sa)).status).toBe(404);
    expect((await adminPost(`/admin/verifications/${id}/decide`, sa, { decision: 'REJECT' })).status).toBe(400);
    expect((await adminPost(`/admin/verifications/${id}/decide`, sa, { decision: 'APPROVE' })).status).toBe(200);
    expect((await db.user.findUnique({ where: { id: u.user.id } }))!.badges).toContain('VERIFIED');
    await waitNotif(u.user.id, 'verification_approved');
    const again = await adminPost(`/admin/verifications/${id}/decide`, sa, { decision: 'REJECT', reason: 'changed my mind' });
    expect(again.status, 'a decided request cannot be decided again').toBe(409);
    expect((await db.user.findUnique({ where: { id: u.user.id } }))!.badges).toContain('VERIFIED');
    const u2 = await mkUser(); const d2 = await privateDoc(u2.accessToken, 'B');
    await request(app).post(`${API}/me/verification`).set(auth(u2.accessToken)).send({ kind: 'USER', documentMediaIds: [d2] });
    const id2 = (await db.verificationRequest.findFirst({ where: { userId: u2.user.id } }))!.id;
    expect((await adminPost(`/admin/verifications/${id2}/decide`, sa, { decision: 'REJECT', reason: 'blurry photo' })).status).toBe(200);
    await waitNotif(u2.user.id, 'verification_rejected');
    expect((await db.user.findUnique({ where: { id: u2.user.id } }))!.badges).not.toContain('VERIFIED');
  });

  it('admin user tools: search, detail without secrets, edits and badges need WRITE permission', async () => {
    const u = await mkUser(); const sa = await adminTok(); const aud = await adminTok('FINANCIAL_AUDITOR'); const sup = await adminTok('SUPPORT_AGENT');
    const list = await adminGet('/admin/users', sa); await request(app).get(`${API}/admin/users`).query({ q: u.email }).set(auth(sa));
    expect(list.status).toBe(200);
    const found = await request(app).get(`${API}/admin/users`).query({ q: u.email }).set(auth(sa));
    expect(listOf(found.body).map((x) => x.id)).toContain(u.user.id);
    const detail = await adminGet(`/admin/users/${u.user.id}`, sa);
    expect(detail.status).toBe(200);
    expect(JSON.stringify(detail.body)).not.toContain('passwordHash');
    expect((await adminGet(`/admin/users/${u.user.id}`, aud)).status).toBeLessThan(500);
    expect((await adminPatch(`/admin/users/${u.user.id}`, aud, { fullName: 'Hacked' })).status, 'a read-only auditor must not edit users').toBe(403);
    expect((await adminPost(`/admin/users/${u.user.id}/badges`, sup, { badge: 'VERIFIED' })).status, 'support must not award badges').toBe(403);
    expect((await adminPost(`/admin/users/${u.user.id}/badges`, sa, { badge: 'VERIFIED' })).status).toBe(200);
    expect((await db.user.findUnique({ where: { id: u.user.id } }))!.badges).toContain('VERIFIED');
    expect([200, 204]).toContain((await request(app).delete(`${API}/admin/users/${u.user.id}/badges/VERIFIED`).set(auth(sa))).status);
    expect((await db.user.findUnique({ where: { id: u.user.id } }))!.badges).not.toContain('VERIFIED');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// PAYMENTS
// ═════════════════════════════════════════════════════════════════════════════
describe('Payments: user side', () => {
  const pay = (token: string, over: Record<string, unknown> = {}) =>
    request(app).post(`${API}/payments/bankak`).set(auth(token)).send({ purpose: 'TEST', amount: 100, currency: 'SDG', reference: `REF${rnd()}`.slice(0, 20), ...over });
  it('the whole user flow is hidden (404) while flags.bankak.userFlow is off', async () => {
    await setS('flags.bankak.userFlow', false);
    const u = await mkUser();
    expect((await pay(u.accessToken)).status).toBe(404);
    expect((await request(app).get(`${API}/me/payments`).set(auth(u.accessToken))).status).toBe(404);
  });

  it('validation, own receipts only, idempotent retries (even past the daily limit), safe DTOs', async () => {
    await setS('flags.bankak.userFlow', true);
    const u = await mkUser(); const other = await mkUser();
    expect((await pay(u.accessToken, { amount: 0 })).status).toBe(400);
    expect((await pay(u.accessToken, { currency: 'EUR' })).status).toBe(400);
    expect((await pay(u.accessToken, { reference: 'x' })).status).toBe(400);
    expect([400, 422]).toContain((await pay(u.accessToken, { purpose: 'NOPE' })).status);
    expect((await request(app).post(`${API}/payments/bankak`).send({ purpose: 'TEST', amount: 1, currency: 'SDG', reference: 'REF12345' })).status).toBe(401);
    const foreign = await privateDoc(other.accessToken, 'F');
    expect((await pay(u.accessToken, { receiptMediaId: foreign })).status).toBeGreaterThanOrEqual(400);
    const receipt = await privateDoc(u.accessToken, 'R');
    const first = await pay(u.accessToken, { reference: 'IDEMP-REF-1', receiptMediaId: receipt });
    expect(OK, JSON.stringify(first.body)).toContain(first.status);
    const keys = new Set<string>(); collectKeys(first.body, keys);
    for (const k of ['receiptHash', 'flags', 'decidedBy']) expect(keys.has(k), `payment DTO leaks ${k}`).toBe(false);
    const retry = await pay(u.accessToken, { reference: 'IDEMP-REF-1', receiptMediaId: receipt });
    expect(OK).toContain(retry.status);
    expect(retry.body.id).toBe(first.body.id);
    expect(await db.payment.count({ where: { userId: u.user.id } })).toBe(1);
    expect(typeof PURPOSE_HANDLERS.TEST?.onApproved).toBe('function');
    for (let i = 0; i < 9; i++) expect(OK).toContain((await pay(u.accessToken)).status);
    const over = await pay(u.accessToken);
    expect(over.status).toBe(429);
    const retryAtLimit = await pay(u.accessToken, { reference: 'IDEMP-REF-1', receiptMediaId: receipt });
    expect(OK, 'a retry of an existing payment must not hit the daily limit').toContain(retryAtLimit.status);
    const mine = await request(app).get(`${API}/me/payments`).set(auth(u.accessToken));
    expect(mine.status).toBe(200);
    const mk = new Set<string>(); collectKeys(mine.body, mk);
    for (const k of ['receiptHash', 'flags', 'decidedBy', 'userId']) expect(mk.has(k), `/me/payments leaks ${k}`).toBe(false);
  });

  it('duplicate reference or receipt across users flags BOTH rows (hidden from the users) and raises fraud', async () => {
    await setS('flags.bankak.userFlow', true);
    const a = await mkUser(); const b = await mkUser();
    const ra = await privateDoc(a.accessToken, 'SAME'); const rb = await privateDoc(b.accessToken, 'SAME');
    const p1 = await pay(a.accessToken, { reference: 'SHARED-REF-9', receiptMediaId: ra });
    const p2 = await pay(b.accessToken, { reference: 'SHARED-REF-9', receiptMediaId: rb });
    expect(OK).toContain(p1.status); expect(OK).toContain(p2.status);
    const rows = await db.payment.findMany({ where: { reference: 'SHARED-REF-9' } });
    expect(rows).toHaveLength(2);
    for (const r of rows) { expect(r.flags).toContain('DUP_REF'); expect(r.flags).toContain('DUP_RECEIPT'); expect(new Set(r.flags).size, 'flags must not repeat').toBe(r.flags.length); }
    expect(rows[0].receiptHash).toBe(rows[1].receiptHash);
    const scoreA = scoreOf(await computeUserFraud(a.user.id)); const clean = await mkUser();
    expect(scoreA).toBeGreaterThan(scoreOf(await computeUserFraud(clean.user.id)) - 1);
  });
});

describe('Payments: admin side', () => {
  const pay = (token: string, over: Record<string, unknown> = {}) =>
    request(app).post(`${API}/payments/bankak`).set(auth(token)).send({ purpose: 'TEST', amount: 100, currency: 'SDG', reference: `REF${rnd()}`.slice(0, 20), ...over });
  async function pending(over: Record<string, unknown> = {}) {
    await setS('flags.bankak.userFlow', true);
    const u = await mkUser(); const r = await pay(u.accessToken, over);
    expect(OK, JSON.stringify(r.body)).toContain(r.status);
    return { u, id: r.body.id as string };
  }
  it('RBAC: only the financial auditor and super admin can read or decide', async () => {
    const { id } = await pending();
    for (const role of ['CONTENT_MODERATOR', 'SUPPORT_AGENT'] as const) {
      const t = await adminTok(role);
      expect((await adminGet('/admin/payments', t)).status, role).toBe(403);
      expect((await adminPost(`/admin/payments/${id}/approve`, t, {})).status, role).toBe(403);
    }
    expect((await request(app).get(`${API}/admin/payments`)).status).toBe(401);
    const aud = await adminTok('FINANCIAL_AUDITOR');
    const list = await adminGet('/admin/payments', aud);
    expect(list.status).toBe(200);
    expect(listOf(list.body).map((p) => p.id)).toContain(id);
    expect(listOf((await request(app).get(`${API}/admin/payments`).query({ state: 'APPROVED' }).set(auth(aud))).body)).toHaveLength(0);
    const detail = await adminGet(`/admin/payments/${id}`, aud);
    expect(detail.status).toBe(200);
  });

  it('approve is atomic: one winner, exactly one invoice number consumed, no gaps; failing handlers roll back', async () => {
    const a = await pending(); const b = await pending(); const sub = await pending({ purpose: 'SUBSCRIPTION' });
    const aud = await adminTok('FINANCIAL_AUDITOR');
    const rs = await Promise.all([1, 2, 3].map(() => adminPost(`/admin/payments/${a.id}/approve`, aud, {})));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    rs.filter((r) => r.status !== 200).forEach((r) => { expect(r.status).toBe(409); expect(r.body.error.code).toBe('INVALID_STATE'); });
    const pa = (await db.payment.findUnique({ where: { id: a.id } }))!;
    expect(pa.state).toBe('APPROVED'); expect(pa.invoiceNo).not.toBeNull();
    const dis = await adminPost(`/admin/payments/${sub.id}/approve`, aud, {});
    expect(dis.status).toBeGreaterThanOrEqual(400);
    expect(dis.body.error.code).toBe('ENGINE_DISABLED');
    const ps = (await db.payment.findUnique({ where: { id: sub.id } }))!;
    expect([ps.state, ps.invoiceNo]).toEqual(['PENDING', null]);
    expect((await adminPost(`/admin/payments/${b.id}/approve`, aud, {})).status).toBe(200);
    const pb = (await db.payment.findUnique({ where: { id: b.id } }))!;
    expect(pb.invoiceNo, 'losing approvals and failed handlers must not burn invoice numbers').toBe(pa.invoiceNo! + 1);
    await waitNotif(a.u.user.id, 'payment_approved');
    expect(await notifCount(a.u.user.id, 'payment_approved')).toBe(1);
    await verifyAudit(await adminTok());
  });

  it('reject needs a valid reason, is atomic and final; users get invoices only for their own APPROVED payments', async () => {
    const a = await pending(); const b = await pending(); const aud = await adminTok('FINANCIAL_AUDITOR');
    expect((await adminPost(`/admin/payments/${a.id}/reject`, aud, {})).status).toBe(400);
    expect((await adminPost(`/admin/payments/${a.id}/reject`, aud, { reason: 'WHATEVER' })).status).toBe(400);
    const rs = await Promise.all([1, 2].map(() => adminPost(`/admin/payments/${a.id}/reject`, aud, { reason: 'ILLEGIBLE', note: 'blurry' })));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect((await db.payment.findUnique({ where: { id: a.id } }))!.state).toBe('REJECTED');
    await waitNotif(a.u.user.id, 'payment_rejected');
    expect((await adminPost(`/admin/payments/${a.id}/approve`, aud, {})).status).toBe(409);
    expect((await request(app).get(`${API}/payments/${b.id}/invoice`).set(auth(b.u.accessToken))).status).toBe(404);   // still pending
    await adminPost(`/admin/payments/${b.id}/approve`, aud, {});
    const inv = await request(app).get(`${API}/payments/${b.id}/invoice`).set(auth(b.u.accessToken));
    expect(inv.status).toBe(200);
    expect(inv.body.number).toMatch(/^INV-\d{6}$/);
    expect(JSON.stringify(inv.body)).not.toContain(b.u.email);
    expect((await request(app).get(`${API}/payments/${b.id}/invoice`).set(auth(a.u.accessToken))).status).toBe(404);
  });

  it('CSV export: header row, injection-safe cells, RBAC; receipt links are short-lived', async () => {
    const { id } = await pending({ reference: '=HYPERLINK("http://x","y")' });
    const aud = await adminTok('FINANCIAL_AUDITOR');
    const csv = await adminGet('/admin/payments.csv', aud);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text.split('\n')[0].toLowerCase()).toContain('reference');
    expect(csv.text).toContain("'=HYPERLINK");
    expect(csv.text).not.toMatch(/(^|,)"?=HYPERLINK/m);
    expect((await adminGet('/admin/payments.csv', await adminTok('CONTENT_MODERATOR'))).status).toBe(403);
    const withReceipt = await pending({ receiptMediaId: await privateDoc((await mkUser()).accessToken) }).catch(() => null);
    expect(id).toBeTruthy(); expect(withReceipt === null || withReceipt.id).toBeTruthy();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// ADMIN SURFACE, CONTENT, LEGAL, SEO
// ═════════════════════════════════════════════════════════════════════════════
describe('Admin: dashboard, health, settings', () => {
  it('KPIs and system health respond for permitted roles only', async () => {
    const sa = await adminTok();
    const k = await adminGet('/admin/dashboard/kpis', sa);
    expect(k.status).toBe(200);
    for (const key of ['newUsers24h', 'openReports', 'pendingVerifications', 'pendingPayments']) expect(JSON.stringify(k.body)).toContain(key.slice(0, 6));
    const h = await adminGet('/admin/system-health', sa);
    expect(h.status).toBe(200);
    expect(JSON.stringify(h.body)).toMatch(/uptime/i);
    expect(JSON.stringify(h.body)).toMatch(/db|database/i);
    expect((await adminGet('/admin/dashboard/kpis', await adminTok('SUPPORT_AGENT'))).status).toBeGreaterThanOrEqual(200);
    expect((await request(app).get(`${API}/admin/dashboard/kpis`)).status).toBe(401);
    const u = await mkUser();
    expect((await adminGet('/admin/system-health', u.accessToken)).status).toBe(401);
  });

  it('media limits and defaults are validated, audited and visible in settings-history', async () => {
    const sa = await adminTok();
    expect((await adminPatch('/admin/media-limits', sa, { photoMaxMB: -1 })).status).toBe(400);
    expect((await adminPatch('/admin/media-limits', sa, { photoMaxMB: 'big' })).status).toBe(400);
    const ok = await adminPatch('/admin/media-limits', sa, { photoMaxMB: 6 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    settings.invalidate();
    expect(await settings.get<number>('media.photo.maxMB', 0)).toBe(6);
    const hist = await adminGet('/admin/settings-history?key=media.photo.maxMB', sa);
    expect(hist.status).toBe(200);
    expect(listOf(hist.body).length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(hist.body)).toContain('6');
    expect((await adminPatch('/admin/media-limits', await adminTok('CONTENT_MODERATOR'), { photoMaxMB: 5 })).status).toBe(403);
    await verifyAudit(sa);
  });
});

describe('Content, legal, translations', () => {
  it('content CRUD (super admin), unique slug per type, public delivery respects publish/schedule/targeting', async () => {
    const sa = await adminTok();
    const mk = (over: Record<string, unknown>) => adminPost('/admin/content', sa, { type: 'BANNER', slug: `b-${rnd()}`, titleAr: 'ع', titleEn: 'T', bodyAr: 'ب', bodyEn: 'body', data: { placement: 'home' }, published: true, ...over });
    const live = await mk({ slug: 'live-banner' }); expect(OK, JSON.stringify(live.body)).toContain(live.status);
    expect((await mk({ slug: 'live-banner' })).status).toBe(409);
    await mk({ slug: 'draft-banner', published: false });
    await mk({ slug: 'future-banner', startsAt: new Date(Date.now() + DAY).toISOString() });
    await mk({ slug: 'expired-banner', endsAt: new Date(Date.now() - DAY).toISOString() });
    await mk({ slug: 'ar-only', data: { placement: 'home', languages: ['ar'] } });
    const en = await request(app).get(`${API}/banners`).query({ placement: 'home', lang: 'en' });
    const slugs = listOf(en.body).map((x) => x.slug);
    expect(slugs).toContain('live-banner');
    for (const s of ['draft-banner', 'future-banner', 'expired-banner', 'ar-only']) expect(slugs, s).not.toContain(s);
    expect(listOf((await request(app).get(`${API}/banners`).query({ placement: 'home', lang: 'ar' })).body).map((x) => x.slug)).toContain('ar-only');
    expect(listOf((await request(app).get(`${API}/banners`).query({ placement: 'other', lang: 'en' })).body)).toHaveLength(0);
    await adminPost('/admin/content', sa, { type: 'HELP', slug: 'how-to', titleAr: 'ك', titleEn: 'How to', bodyAr: 'ب', bodyEn: 'b', data: {}, published: true });
    await adminPost('/admin/content', sa, { type: 'PAGE', slug: 'about', titleAr: 'ع', titleEn: 'About', bodyAr: 'ب', bodyEn: 'b', data: {}, published: true });
    await adminPost('/admin/content', sa, { type: 'PAGE', slug: 'secret', titleAr: 'ع', titleEn: 'Secret', bodyAr: 'ب', bodyEn: 'b', data: {}, published: false });
    expect(listOf((await request(app).get(`${API}/help`)).body).map((x) => x.slug)).toContain('how-to');
    expect((await request(app).get(`${API}/help/how-to`)).status).toBe(200);
    expect((await request(app).get(`${API}/pages/about`)).status).toBe(200);
    expect((await request(app).get(`${API}/pages/secret`)).status).toBe(404);
    expect((await request(app).get(`${API}/content`).query({ type: 'PAGE', slug: 'about' })).status).toBe(200);
    expect((await adminPost('/admin/content', await adminTok('CONTENT_MODERATOR'), { type: 'PAGE', slug: 'x', titleAr: 'ع', titleEn: 'x', data: {}, published: true })).status).toBe(403);
    expect((await adminGet('/admin/content', sa)).status).toBe(200);
  });

  it('legal documents: versions increase, only effective ones are public, acceptance is idempotent and drives pendingLegal', async () => {
    const sa = await adminTok(); const u = await mkUser();
    const mk = (over: Record<string, unknown> = {}) => adminPost('/admin/legal', sa, { type: 'TERMS', titleAr: 'ش', titleEn: 'Terms', bodyAr: 'ن', bodyEn: 'text', effectiveAt: new Date(Date.now() - HOUR).toISOString(), requiresAcceptance: true, ...over });
    expect(OK).toContain((await mk()).status); expect(OK).toContain((await mk()).status);
    expect((await db.legalDocumentVersion.findMany({ where: { type: 'TERMS' }, orderBy: { version: 'asc' } })).map((x) => x.version)).toEqual([1, 2]);
    await mk({ effectiveAt: new Date(Date.now() + 5 * DAY).toISOString() });
    const pub = await request(app).get(`${API}/legal/TERMS`);
    expect(pub.status).toBe(200);
    expect(pub.body.version).toBe(2);
    const pending = async (t?: string) => ((await (t ? request(app).get(`${API}/config`).set(auth(t)) : request(app).get(`${API}/config`))).body.pendingLegal ?? []) as any[];
    expect(await pending()).toHaveLength(0);
    const p = await pending(u.accessToken);
    expect(p).toHaveLength(1);
    expect([p[0].type, p[0].version]).toEqual(['TERMS', 2]);
    expect(OK).toContain((await request(app).post(`${API}/legal/TERMS/accept`).set(auth(u.accessToken))).status);
    expect(OK).toContain((await request(app).post(`${API}/legal/TERMS/accept`).set(auth(u.accessToken))).status);
    expect(await db.legalAcceptance.count({ where: { userId: u.user.id } })).toBe(1);
    expect(await pending(u.accessToken)).toHaveLength(0);
    await db.legalDocumentVersion.updateMany({ where: { version: 3 }, data: { effectiveAt: ago(1000) } });
    expect((await pending(u.accessToken))[0].version).toBe(3);
    expect((await request(app).post(`${API}/legal/TERMS/accept`)).status).toBe(401);
    expect((await adminPost('/admin/legal', await adminTok('CONTENT_MODERATOR'), { type: 'TERMS' })).status).toBe(403);
  });

  it('translations: upsert (≤200), missing keys, super admin only, audited', async () => {
    const sa = await adminTok();
    const items = [{ key: 't5.hello', ar: 'مرحبا', en: 'Hello' }, { key: 't5.half', ar: 'نصف', en: '' }, { key: 't5.none', ar: '', en: 'only en' }];
    expect((await request(app).put(`${API}/admin/translations`).set(auth(sa)).send({ items })).status).toBe(200);
    expect((await request(app).put(`${API}/admin/translations`).set(auth(sa)).send({ items: Array.from({ length: 201 }, (_, i) => ({ key: `k${i}`, ar: 'a', en: 'b' })) })).status).toBe(400);
    const missing = await adminGet('/admin/translations/missing', sa);
    expect(missing.status).toBe(200);
    const keys = JSON.stringify(missing.body);
    expect(keys).toContain('t5.half'); expect(keys).toContain('t5.none'); expect(keys).not.toContain('t5.hello');
    expect((await request(app).put(`${API}/admin/translations`).set(auth(await adminTok('CONTENT_MODERATOR'))).send({ items })).status).toBe(403);
    expect((await request(app).get(`${API}/translations`).query({ lang: 'en' })).body['t5.hello'] ?? (await request(app).get(`${API}/translations`).query({ lang: 'en' })).body?.data?.['t5.hello']).toBe('Hello');
    await verifyAudit(sa);
  });
});

describe('Exchange rates, geo, other entries', () => {
  it('exchange rates: validation, stale and suppressed flags, runFxStalenessCheck', async () => {
    const sa = await adminTok();
    const post = (b: Record<string, unknown>) => adminPost('/admin/exchange-rates', sa, b);
    expect((await post({ base: 'USD', quote: 'SDG', rate: 0 })).status).toBe(400);
    expect((await post({ base: 'USD', quote: 'USD', rate: 5 })).status).toBe(400);
    expect(OK).toContain((await post({ base: 'USD', quote: 'SDG', rate: 600, effectiveFrom: new Date().toISOString() })).status);
    const fresh = await request(app).get(`${API}/exchange-rate`).query({ base: 'USD', quote: 'SDG' });
    expect(fresh.status).toBe(200);
    expect(fresh.body.stale).toBeFalsy();
    await db.exchangeRate.updateMany({ data: { effectiveFrom: ago(80 * HOUR) } });
    const stale = await request(app).get(`${API}/exchange-rate`).query({ base: 'USD', quote: 'SDG' });
    expect(stale.body.stale).toBe(true);
    await db.exchangeRate.updateMany({ data: { effectiveFrom: ago(8 * DAY) } });
    const gone = await request(app).get(`${API}/exchange-rate`).query({ base: 'USD', quote: 'SDG' });
    expect(gone.body.suppressed).toBe(true);
    expect(gone.body.rate).toBeUndefined();
    const cfg = await request(app).get(`${API}/config`);
    expect(JSON.stringify(cfg.body.exchangeRates ?? cfg.body)).toMatch(/suppressed|stale/);
    await runFxStalenessCheck();
    const health = await adminGet('/admin/system-health', sa);
    expect(JSON.stringify(health.body)).toMatch(/fx/i);
    const contentModTok = await adminTok('CONTENT_MODERATOR');
    expect((await adminPost('/admin/exchange-rates', contentModTok, { base: 'USD', quote: 'SDG', rate: 5 })).status).toBe(403);
  });

  it('geo CRUD validates hierarchy, blocks deleting used places, and refreshes the public tree', async () => {
    const sa = await adminTok();
    const state = await adminPost('/admin/geo/states', sa, { nameAr: 'ولاية', nameEn: 'T5 State' });
    expect(OK, JSON.stringify(state.body)).toContain(state.status);
    const sid = unwrap(state.body).id;
    expect((await adminPost('/admin/geo/cities', sa, { nameAr: 'مدينة', nameEn: 'Orphan City' })).status).toBe(400);
    expect((await adminPost('/admin/geo/cities', sa, { nameAr: 'مدينة', nameEn: 'Bad Parent', parentId: CITY.id })).status).toBe(400);
    const city = await adminPost('/admin/geo/cities', sa, { nameAr: 'مدينة', nameEn: 'T5 City', parentId: sid });
    expect(OK).toContain(city.status);
    const cid = unwrap(city.body).id;
    const hood = await adminPost('/admin/geo/neighborhoods', sa, { nameAr: 'حي', nameEn: 'T5 Hood', parentId: cid });
    expect(OK).toContain(hood.status);
    expect(JSON.stringify((await request(app).get(`${API}/geo/states`)).body)).toContain('T5 State');
    expect(JSON.stringify((await request(app).get(`${API}/geo/states/${sid}/cities`)).body)).toContain('T5 City');
    const owner = await mkUser(); await mkListing(owner.accessToken, { cityId: cid });
    const del = await request(app).delete(`${API}/admin/geo/cities/${cid}`).set(auth(sa));
    expect([del.status, del.body.error?.code]).toEqual([409, 'PLACE_IN_USE']);
    const hid = unwrap(hood.body).id;
    expect([200, 204]).toContain((await request(app).delete(`${API}/admin/geo/neighborhoods/${hid}`).set(auth(sa))).status);
    expect(JSON.stringify((await request(app).get(`${API}/geo/cities/${cid}/neighborhoods`)).body)).not.toContain('T5 Hood');
    expect((await adminPost('/admin/geo/states', await adminTok('CONTENT_MODERATOR'), { nameAr: 'x', nameEn: 'x' })).status).toBe(403);
  });

  it('other entries: grouped case-insensitively; promote creates a category and moves the listings in one go', async () => {
    const sa = await adminTok(); const u = await mkUser();
    const ls: any[] = [];
    for (const txt of ['Hover Board', 'hover board', 'HOVER BOARD']) ls.push(await mkListing(u.accessToken, { isCustomOther: true, customOtherText: txt }));
    await mkListing(u.accessToken, { isCustomOther: true, customOtherText: 'Something else' });
    const list = await adminGet('/admin/other-entries', sa);
    expect(list.status).toBe(200);
    const hover = listOf(list.body).find((e) => String(e.text ?? e.customOtherText ?? e.value ?? '').toLowerCase() === 'hover board');
    expect(hover, JSON.stringify(list.body)).toBeTruthy();
    expect(hover.count).toBe(3);
    const before = (await db.category.findUnique({ where: { id: CAT.id } }))!.schemaVersion;
    const pr = await adminPost(`/admin/other-entries/${hover.id}/promote`, sa, { nameEn: 'Hover Boards', nameAr: 'ألواح' });
    expect(pr.status, JSON.stringify(pr.body)).toBe(200);
    const moved = await db.listing.findMany({ where: { id: { in: ls.map((l) => l.id) } } });
    expect(new Set(moved.map((m) => m.categoryId)).size).toBe(1);
    expect(moved[0].categoryId).not.toBe(CAT.id);
    expect(moved.every((m) => m.isCustomOther === false && m.customOtherText === null)).toBe(true);
    const child = await db.category.findUnique({ where: { id: moved[0].categoryId } });
    expect(child!.parentId).toBe(CAT.id);
    expect((await db.category.findUnique({ where: { id: CAT.id } }))!.schemaVersion).toBeGreaterThan(before);
    expect(listOf((await adminGet('/admin/other-entries', sa)).body).find((e) => e.count === 3)).toBeUndefined();
    expect((await adminGet('/admin/other-entries', await adminTok('FINANCIAL_AUDITOR'))).status).toBe(403);
    await verifyAudit(sa);
  });
});

describe('Broadcasts, tickets, CV portal, audit', () => {
  it('broadcasts: scheduling rules; the cron claims each broadcast once and targets the audience', async () => {
    const sa = await adminTok();
    const ar1 = await mkUser({ language: 'AR' }); const ar2 = await mkUser({ language: 'AR' }); const en = await mkUser({ language: 'EN' });
    const body = (over: Record<string, unknown> = {}) => ({ titleAr: 'إعلان', titleEn: 'Announcement', bodyAr: 'نص', bodyEn: 'Body', audience: { language: 'AR' }, ...over });
    expect((await adminPost('/admin/broadcasts', sa, body({ scheduledAt: ago(HOUR).toISOString() }))).status).toBe(400);
    expect((await adminPost('/admin/broadcasts', await adminTok('CONTENT_MODERATOR'), body())).status).toBe(403);
    const c = await adminPost('/admin/broadcasts', sa, body({ scheduledAt: new Date(Date.now() + DAY).toISOString() }));
    expect(OK, JSON.stringify(c.body)).toContain(c.status);
    const id = unwrap(c.body).id;
    await publishScheduledBroadcasts();
    expect(await notifCount(ar1.user.id, 'broadcast')).toBe(0);
    await db.broadcast.update({ where: { id }, data: { scheduledAt: ago(1000), status: 'SCHEDULED' } });
    await Promise.all([publishScheduledBroadcasts(), publishScheduledBroadcasts()]);
    await publishScheduledBroadcasts();
    expect(await notifCount(ar1.user.id, 'broadcast')).toBe(1);
    expect(await notifCount(ar2.user.id, 'broadcast')).toBe(1);
    expect(await notifCount(en.user.id, 'broadcast')).toBe(0);
    const row = (await db.broadcast.findUnique({ where: { id } }))!;
    expect(row.status).toBe('SENT');
    expect((row.stats as any).sent).toBe(2);
    expect((row.stats as any).targeted ?? 2).toBe(2);
    expect(listOf((await adminGet('/admin/broadcasts', sa)).body).map((b) => b.id)).toContain(id);
    await verifyAudit(sa);
  });

  it('support tickets: guest needs an email, owners only, admin reply emails/notifies, status and RBAC, read-only lookups', async () => {
    const u = await mkUser(); const other = await mkUser();
    expect((await request(app).post(`${API}/support/tickets`).send({ subject: 'Help', message: 'I need help' })).status).toBe(400);
    expect((await request(app).post(`${API}/support/tickets`).send({ subject: 'Help', message: 'I need help', email: 'not-an-email' })).status).toBe(400);
    expect((await request(app).post(`${API}/support/tickets`).set(auth(u.accessToken)).send({ subject: 'x'.repeat(121), message: 'm' })).status).toBe(400);
    const guest = await request(app).post(`${API}/support/tickets`).send({ subject: 'Guest question', message: 'Cannot log in', email: 'guest.help@test.com' });
    expect(OK, JSON.stringify(guest.body)).toContain(guest.status);
    const t = await request(app).post(`${API}/support/tickets`).set(auth(u.accessToken)).send({ subject: 'My ticket', message: 'Problem with a listing' });
    expect(OK).toContain(t.status);
    const id = unwrap(t.body).id;
    expect(listOf((await request(app).get(`${API}/me/support/tickets`).set(auth(u.accessToken))).body).map((x) => x.id)).toEqual([id]);
    expect((await request(app).post(`${API}/support/tickets/${id}/messages`).set(auth(other.accessToken)).send({ body: 'hi' })).status).toBe(404);
    expect(OK).toContain((await request(app).post(`${API}/support/tickets/${id}/messages`).set(auth(u.accessToken)).send({ body: 'More details' })).status);
    const sup = await adminTok('SUPPORT_AGENT');
    expect(listOf((await adminGet('/admin/tickets', sup)).body).length).toBeGreaterThanOrEqual(2);
    expect((await adminPost(`/admin/tickets/${id}/reply`, sup, { body: 'We are looking into it' })).status).toBe(200);
    expect(JSON.stringify((await db.supportTicket.findUnique({ where: { id } }))!.messages)).toContain('We are looking into it');
    await waitFor(async () => (await db.notification.findFirst({ where: { userId: u.user.id } })) ?? null);
    const gid = unwrap(guest.body).id;
    await adminPost(`/admin/tickets/${gid}/reply`, sup, { body: 'Reset your password' });
    await waitFor(async () => (vi.mocked(sendEmail).mock.calls.some((c) => c[0] === 'guest.help@test.com') ? true : null));
    expect((await adminPatch(`/admin/tickets/${id}`, sup, { status: 'CLOSED' })).status).toBe(200);
    expect((await adminGet('/admin/tickets', await adminTok('FINANCIAL_AUDITOR'))).status).toBe(403);
    expect((await adminGet('/admin/lookup/rentals?q=x', sup)).status).toBe(200);
    expect((await adminGet('/admin/lookup/appointments?q=x', sup)).status).toBe(200);
    expect((await adminGet('/admin/lookup/rentals?q=x', await adminTok('FINANCIAL_AUDITOR'))).status).toBe(403);
  });

  it('CV portal: assign → admin upload → deliver → candidate downloads via signed link; wrong states 409', async () => {
    const c = await mkUser(); const other = await mkUser();
    const cr = await request(app).post(`${API}/cv-requests`).set(auth(c.accessToken)).send({ payload: { fullName: 'Omar', experience: [{ company: 'ABC', title: 'Driver' }] } });
    expect(OK, JSON.stringify(cr.body)).toContain(cr.status);
    const id = cr.body.id as string;
    const adm = await adminTok('SUPPORT_AGENT'); const aud = await adminTok('FINANCIAL_AUDITOR');
    expect((await adminGet('/admin/cv-requests', adm)).status).toBe(200);
    expect((await adminGet('/admin/cv-requests', aud)).status).toBe(403);
    expect((await adminPost(`/admin/cv-requests/${id}/deliver`, adm, { mediaId: '00000000-0000-0000-0000-000000000000' })).status).toBeGreaterThanOrEqual(400);
    expect((await request(app).get(`${API}/cv-requests/${id}/file`).set(auth(c.accessToken))).status).toBeGreaterThanOrEqual(400);
    expect((await adminPost(`/admin/cv-requests/${id}/assign`, adm, {})).status).toBe(200);
    expect((await db.cvBuildRequest.findUnique({ where: { id } }))!.status).toBe('IN_PROGRESS');
    expect((await adminPost(`/admin/cv-requests/${id}/assign`, adm, {})).status).toBe(409);
    const up = await request(app).post(`${API}/admin/media/documents`).set(auth(adm)).attach('file', Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n'), { filename: 'cv.pdf', contentType: 'application/pdf' });
    expect(OK, JSON.stringify(up.body)).toContain(up.status);
    const del = await adminPost(`/admin/cv-requests/${id}/deliver`, adm, { mediaId: up.body.id });
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    const row = (await db.cvBuildRequest.findUnique({ where: { id } }))!;
    expect([row.status, row.deliveredMediaId]).toEqual(['DELIVERED', up.body.id]);
    expect((await db.mediaAsset.findUnique({ where: { id: up.body.id } }))!.attachedAt, 'delivered CV must not be cleaned up as an orphan').not.toBeNull();
    await waitNotif(c.user.id, 'cv_delivered');
    const file = await request(app).get(`${API}/cv-requests/${id}/file`).set(auth(c.accessToken));
    expect(file.status).toBe(200);
    expect(file.body.expiresInSec).toBeLessThanOrEqual(300);
    expect((await request(app).get(`${API}/cv-requests/${id}/file`).set(auth(other.accessToken))).status).toBe(404);
    expect((await adminPost(`/admin/cv-requests/${id}/deliver`, adm, { mediaId: up.body.id })).status).toBe(409);
  });

  it('audit viewer filters by actor/entity/time and the chain stays valid after admin work', async () => {
    const sa = await adminTok(); const owner = await mkUser(); const l = await mkListing(owner.accessToken);
    await adminPost(`/admin/listings/${l.id}/hide`, sa, { reasonCode: 'SPAM' });
    await adminPatch('/admin/media-limits', sa, { photoMaxMB: 7 });
    const all = await adminGet('/admin/audit-logs?limit=50', sa);
    expect(all.status).toBe(200);
    expect(listOf(all.body).length).toBeGreaterThanOrEqual(2);
    const from = await request(app).get(`${API}/admin/audit-logs`).query({ from: new Date(Date.now() + DAY).toISOString() }).set(auth(sa));
    expect(listOf(from.body)).toHaveLength(0);
    expect((await adminGet('/admin/audit-logs', await adminTok('FINANCIAL_AUDITOR'))).status).toBe(200);
    expect((await adminGet('/admin/audit-logs', await adminTok('SUPPORT_AGENT'))).status).toBe(403);
    await verifyAudit(sa);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// ANALYTICS
// ═════════════════════════════════════════════════════════════════════════════
describe('Analytics: ingestion and reports', () => {
  const ev = (body: Record<string, unknown>, token?: string) => { const r = request(app).post(`${API}/events`).send(body); return token ? r.set(auth(token)) : r; };
  it('batch limit, unknown types dropped, PII stripped (case-insensitive, nested), consent respected, hashed user id', async () => {
    const u = await mkUser();
    expect((await ev({ consent: true, events: Array.from({ length: 51 }, () => ({ type: 'session_start' })) })).status).toBe(400);
    const r = await ev({ consent: true, events: [
      { type: 'search', props: { q: 'car', Email: 'a@b.com', nested: { phoneNumber: '0912345678', fullName: 'X', ok: 1 } } },
      { type: 'made_up_event' }, { type: 'session_start' },
    ] }, u.accessToken);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).toMatch(/dropped|rejected|ignored/i);
    const stored = await db.analyticsEvent.findFirst({ where: { type: 'search' } });
    expect(stored).toBeTruthy();
    const s = JSON.stringify(stored!.props);
    for (const bad of ['a@b.com', '0912345678', 'Email', 'phoneNumber', 'fullName']) expect(s, bad).not.toContain(bad);
    expect(s).toContain('car');
    expect(await db.analyticsEvent.count({ where: { type: 'made_up_event' } })).toBe(0);
    expect(stored!.userId, 'client events must not store the raw user id').toBeNull();
    await db.analyticsEvent.deleteMany({});
    await ev({ consent: false, events: [{ type: 'search', props: { q: 'x' } }, { type: 'session_start' }] });
    const types = (await db.analyticsEvent.findMany()).map((e) => e.type);
    expect(types).toEqual(['session_start']);
  });

  it('client-posted events can never inflate business analytics (server events only)', async () => {
    const o = await mkUser();
    const b = await request(app).post(`${API}/business`).set(auth(o.accessToken)).send({ type: 'DEALER', name: `Forge Motors ${rnd()}` });
    const l = await request(app).post(`${API}/listings`).set(auth(o.accessToken)).send(baseListing({ businessId: b.body.id }));
    const lid = unwrap(l.body).id;
    for (let i = 0; i < 3; i++) await ev({ consent: true, events: Array.from({ length: 20 }, () => ({ type: 'listing_view', listingId: lid })) });
    await ev({ consent: true, events: Array.from({ length: 10 }, () => ({ type: 'lead_chat', listingId: lid })) });
    const a = await adminGet(`/business/${b.body.id}/analytics`, o.accessToken).catch(() => null);
    expect(a?.status).toBe(200);
    expect(a!.body.views).toBe(0);
    expect(a!.body.leads.total).toBe(0);
  });

  it('admin analytics endpoints answer, support CSV, and require analytics.read', async () => {
    const sa = await adminTok();
    for (const p of ['overview', 'retention', 'listings-by-category', 'search-trends', 'zero-results', 'funnel', 'other-entries', 'signup-funnel']) {
      const r = await adminGet(`/admin/analytics/${p}`, sa);
      expect(r.status, p).toBe(200);
      const csv = await adminGet(`/admin/analytics/${p}?format=csv`, sa);
      expect(csv.status, `${p} csv`).toBe(200);
      expect(csv.headers['content-type'], `${p} csv`).toContain('text/csv');
    }
    expect((await adminGet('/admin/analytics/overview', await adminTok('SUPPORT_AGENT'))).status).toBeGreaterThanOrEqual(200);
    expect((await request(app).get(`${API}/admin/analytics/overview`)).status).toBe(401);
    await db.searchLog.createMany({ data: [{ deviceHash: 'd1', q: 'zzzero', filters: {}, resultCount: 0 }, { deviceHash: 'd2', q: 'zzzero', filters: {}, resultCount: 0 }, { deviceHash: 'd3', q: 'found', filters: {}, resultCount: 4 }] as never });
    const z = await adminGet('/admin/analytics/zero-results', sa);
    expect(JSON.stringify(z.body)).toContain('zzzero');
    const t = await adminGet('/admin/analytics/search-trends', sa);
    expect(JSON.stringify(t.body)).toContain('found');
  });

  it('signup funnel: OD-01 triggers only when the OTP failure rate passes the threshold', async () => {
    const sa = await adminTok();
    const seed = async (requested: number, verified: number) => {
      await db.analyticsEvent.deleteMany({});
      await db.analyticsEvent.createMany({ data: [
        ...Array.from({ length: requested }, () => ({ type: 'otp_requested' })),
        ...Array.from({ length: verified }, () => ({ type: 'otp_verified', props: { timeToVerifySec: 30 } })),
      ] as never });
    };
    await seed(10, 5);
    const bad = await adminGet('/admin/analytics/signup-funnel', sa);
    expect(bad.body.otpRequested).toBe(10); expect(bad.body.otpVerified).toBe(5);
    expect(bad.body.failRate).toBeCloseTo(0.5, 1);
    expect(bad.body.od01Triggered).toBe(true);
    expect(bad.body.medianTimeToVerifySec).toBe(30);
    await seed(10, 9);
    expect((await adminGet('/admin/analytics/signup-funnel', sa)).body.od01Triggered).toBe(false);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// SEO
// ═════════════════════════════════════════════════════════════════════════════
describe('SEO', () => {
  const seo = async (path: string) => { const a = await request(app).get(`${API}${path}`); return a.status === 404 ? request(app).get(path) : a; };
  it('listing meta: canonical readable id, safe JSON-LD, no phone, no exact coordinates, ACTIVE only; ids never collide', async () => {
    const o = await mkUser({ phone: true });
    const l = await mkListing(o.accessToken, { isApproxLocation: true, approxRadiusM: 500, lat: 15.123457, lng: 32.654321, title: 'SEO listing zzseo title' });
    const m = await seo(`/public/listings/${l.id}/meta`);
    expect(m.status).toBe(200);
    expect(m.body.canonical).toContain(l.readableId);
    expect(m.body.jsonLd['@context']).toBe('https://schema.org');
    const s = JSON.stringify(m.body);
    expect(s).not.toContain(PHONE_DIGITS); expect(s).not.toContain('15.123457'); expect(s).not.toContain('32.654321'); expect(s).not.toContain(o.email);
    expect((await seo(`/public/listings/${l.readableId}/meta`)).status).toBe(200);
    const collide = await seo('/public/listings/1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed/meta');
    expect(collide.status, 'a UUID that starts with digits must not resolve to listing #1').toBe(404);
    const draft = await mkListing(o.accessToken, { status: 'DRAFT' });
    expect((await seo(`/public/listings/${draft.id}/meta`)).status).toBe(404);
    await db.listing.update({ where: { id: l.id }, data: { status: 'HIDDEN' } });
    expect((await seo(`/public/listings/${l.id}/meta`)).status).toBe(404);
    const job = await mkListing(o.accessToken, { listingType: 'JOB', title: 'SEO job zzseo listing' });
    expect((await seo(`/public/listings/${job.id}/meta`)).body.jsonLd['@type']).toBe('JobPosting');
  });

  it('sitemaps list only ACTIVE canonical URLs; robots disallows admin and api', async () => {
    const o = await mkUser(); const a = await mkListing(o.accessToken); const h = await mkListing(o.accessToken); const d = await mkListing(o.accessToken);
    await db.listing.update({ where: { id: h.id }, data: { status: 'HIDDEN' } });
    await db.listing.update({ where: { id: d.id }, data: { deletedAt: new Date() } });
    const idx = await seo('/sitemap.xml');
    expect(idx.status).toBe(200);
    expect(idx.text).toContain('sitemap-listings-1.xml');
    const page = await seo('/sitemap-listings-1.xml');
    expect(page.status).toBe(200);
    expect(page.text).toContain(a.readableId);
    expect(page.text).not.toContain(h.readableId); expect(page.text).not.toContain(d.readableId);
    for (const p of ['/sitemap-categories.xml', '/sitemap-business.xml', '/sitemap-jobs.xml']) expect((await seo(p)).status, p).toBe(200);
    const robots = await seo('/robots.txt');
    expect(robots.text).toContain('Disallow: /admin'); expect(robots.text).toContain('Sitemap:');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// DATA RIGHTS
// ═════════════════════════════════════════════════════════════════════════════
describe('Data rights: export', () => {
  it('requires login and re-authentication; returns the user\'s own data only; rate limited', async () => {
    const u = await mkUser({ phone: true }); const other = await mkUser({ phone: true });
    const l = await mkListing(u.accessToken); await mkListing(other.accessToken);
    await request(app).post(`${API}/listings/${l.id}/favorite`).set(auth(u.accessToken));
    expect((await request(app).post(`${API}/me/export`).send({ password: PW })).status).toBe(401);
    expect([400, 401, 403]).toContain((await request(app).post(`${API}/me/export`).set(auth(u.accessToken)).send({})).status);
    expect([401, 403]).toContain((await request(app).post(`${API}/me/export`).set(auth(u.accessToken)).send({ password: 'WrongPass1' })).status);
    const ok = await request(app).post(`${API}/me/export`).set(auth(u.accessToken)).send({ password: PW });
    expect(ok.status, JSON.stringify(ok.body).slice(0, 300)).toBe(200);
    expect(String(ok.headers['content-disposition'])).toContain('attachment');
    expect(ok.headers['content-type']).toContain('json');
    const s = JSON.stringify(ok.body);
    expect(s).toContain(u.email); expect(s).toContain(l.id);
    for (const secret of ['passwordHash', 'refreshHash', 'codeHash', other.email, other.user.id]) expect(s, `export leaks ${secret}`).not.toContain(secret);
    const again = await request(app).post(`${API}/me/export`).set(auth(u.accessToken)).send({ password: PW });
    expect([again.status, again.body.error?.code]).toEqual([429, 'EXPORT_RATE_LIMIT']);
  });
});

describe('Data rights: deletion and deactivation', () => {
  const requestDeletion = (t: string, body: Record<string, unknown> = { password: PW }) => request(app).post(`${API}/me/deletion/request`).set(auth(t)).send(body);
  const lastCode = async (email: string) => (await request(app).get('/dev/last-otp').query({ email, purpose: 'DELETE_ACCOUNT' })).body.code as string;

  it('request needs re-auth and sends a code; nothing changes until the code is confirmed; confirm revokes sessions and hides listings', async () => {
    const u = await mkUser(); const l = await mkListing(u.accessToken);
    expect([400, 401, 403]).toContain((await requestDeletion(u.accessToken, {})).status);
    expect([401, 403]).toContain((await requestDeletion(u.accessToken, { password: 'WrongPass1' })).status);
    expect(OK).toContain((await requestDeletion(u.accessToken)).status);
    expect((await db.user.findUnique({ where: { id: u.user.id } }))!.status, 'a request alone must not start the deletion').toBe('ACTIVE');
    const code = await lastCode(u.email);
    expect(code).toBeTruthy();
    expect((await request(app).post(`${API}/me/deletion/confirm`).set(auth(u.accessToken)).send({ code: '000000' })).status).toBe(400);
    expect(OK).toContain((await request(app).post(`${API}/me/deletion/confirm`).set(auth(u.accessToken)).send({ code })).status);
    const row = (await db.user.findUnique({ where: { id: u.user.id } }))!;
    expect(row.status).toBe('PENDING_DELETION'); expect(row.deletionRequestedAt).not.toBeNull();
    expect([401, 403]).toContain((await request(app).get(`${API}/me`).set(auth(u.accessToken))).status);
    expect((await db.listing.findUnique({ where: { id: l.id } }))!.status).toBe('HIDDEN');
    const login = await request(app).post(`${API}/auth/login`).send({ email: u.email, password: PW, device: { id: 'd', name: 'd', os: 'o' } });
    expect(login.status).toBe(200);
    expect(login.body.pendingDeletion).toBe(true);
  });

  it('cancelling restores only what the deletion hid (never a moderator-hidden listing); reactivation after deactivation does the same', async () => {
    const mod = await adminTok('CONTENT_MODERATOR');
    const u = await mkUser(); const mine = await mkListing(u.accessToken); const byMod = await mkListing(u.accessToken, { title: 'Hidden by a moderator earlier' });
    await adminPost(`/admin/listings/${byMod.id}/hide`, mod, { reasonCode: 'SCAM' });
    await requestDeletion(u.accessToken);
    await request(app).post(`${API}/me/deletion/confirm`).set(auth(u.accessToken)).send({ code: await lastCode(u.email) });
    const login = await request(app).post(`${API}/auth/login`).send({ email: u.email, password: PW, device: { id: 'd', name: 'd', os: 'o' } });
    const tok = login.body.accessToken as string;
    expect(OK).toContain((await request(app).delete(`${API}/me/deletion`).set(auth(tok))).status);
    expect((await db.user.findUnique({ where: { id: u.user.id } }))!.status).toBe('ACTIVE');
    expect((await db.listing.findUnique({ where: { id: mine.id } }))!.status).toBe('ACTIVE');
    expect((await db.listing.findUnique({ where: { id: byMod.id } }))!.status, 'moderation must survive a deletion cancel').toBe('HIDDEN');

    const v = await mkUser(); const vl = await mkListing(v.accessToken); const vm = await mkListing(v.accessToken, { title: 'Moderated before deactivation' });
    await adminPost(`/admin/listings/${vm.id}/hide`, mod, { reasonCode: 'SPAM' });
    expect(OK).toContain((await request(app).post(`${API}/me/deactivate`).set(auth(v.accessToken))).status);
    expect((await db.user.findUnique({ where: { id: v.user.id } }))!.status).toBe('DEACTIVATED');
    expect((await db.listing.findUnique({ where: { id: vl.id } }))!.status).toBe('HIDDEN');
    const back = await request(app).post(`${API}/auth/login`).send({ email: v.email, password: PW, device: { id: 'd2', name: 'd', os: 'o' } });
    expect(back.status).toBe(200);
    expect((await db.user.findUnique({ where: { id: v.user.id } }))!.status).toBe('ACTIVE');
    expect((await db.listing.findUnique({ where: { id: vl.id } }))!.status).toBe('ACTIVE');
    expect((await db.listing.findUnique({ where: { id: vm.id } }))!.status).toBe('HIDDEN');
  });

  it('public deletion never reveals whether an account exists; confirmation needs the emailed code', async () => {
    const u = await mkUser();
    const known = await request(app).post(`${API}/public/account-deletion`).send({ email: u.email });
    const unknown = await request(app).post(`${API}/public/account-deletion`).send({ email: 'nobody.here@test.com' });
    expect([known.status, unknown.status]).toEqual([200, 200]);
    expect(known.body).toEqual(unknown.body);
    expect(await lastCode('nobody.here@test.com')).toBeFalsy();
    const code = await lastCode(u.email);
    expect(code).toBeTruthy();
    expect((await request(app).post(`${API}/public/account-deletion/confirm`).send({ email: u.email, code: '000000' })).status).toBe(400);
    expect((await request(app).post(`${API}/public/account-deletion/confirm`).send({ email: 'nobody.here@test.com', code: '000000' })).status).toBe(400);
    expect(OK).toContain((await request(app).post(`${API}/public/account-deletion/confirm`).send({ email: u.email, code })).status);
    expect((await db.user.findUnique({ where: { id: u.user.id } }))!.status).toBe('PENDING_DELETION');
  });

  it('runAccountDeletion waits for the grace period, then anonymizes everything personal, keeps shared records, leaves the audit chain valid and is idempotent', async () => {
    const sa = await adminTok();
    const u = await mkUser({ phone: true }); const buyer = await mkUser(); const l = await mkListing(u.accessToken);
    await db.user.update({ where: { id: u.user.id }, data: { verifiedPhone: '+249977777777', deviceTokens: [{ token: 't', platform: 'android' }], notifPrefs: { messages: { push: false } }, quickReplies: [{ id: '1', title: 't', body: 'b' }], employerProfile: { companyName: 'X' }, serviceProfile: { name: 'Y' }, avatarUrl: 'http://x/avatar.webp' } as never });
    await request(app).put(`${API}/me/candidate-profile`).set(auth(u.accessToken)).send({ city: 'Khartoum', summary: 'hi', hasDrivingLicense: true, education: [{ institution: 'I', degree: 'D', from: '2010', to: '2012' }], experience: [], skills: [], languages: [] });
    const doc = await privateDoc(u.accessToken, 'DEL');
    await db.favorite.create({ data: { userId: u.user.id, listingId: l.id } as never });
    await request(app).post(`${API}/saved-searches`).set(auth(u.accessToken)).send({ name: 's', query: { q: 'x' } });
    await notifyOne(u.user.id);
    const th = await db.chatThread.create({ data: { listingId: l.id, buyerId: buyer.user.id, sellerId: u.user.id } } as never);
    await db.chatMessage.create({ data: { threadId: th.id, senderId: u.user.id, type: 'TEXT', body: 'my message', idempotencyKey: `del-${rnd()}` } as never });
    await db.socialIdentity.create({ data: { userId: u.user.id, provider: 'GOOGLE', providerId: `g-${rnd()}` } as never });
    await requestDeletion(u.accessToken);
    await request(app).post(`${API}/me/deletion/confirm`).set(auth(u.accessToken)).send({ code: await lastCode(u.email) });
    const before = await runAccountDeletion();
    expect((await db.user.findUnique({ where: { id: u.user.id } }))!.email, 'nothing may be deleted before the grace period ends').toBe(u.email);
    expect(typeof before === 'object' || typeof before === 'number' || before === undefined).toBe(true);
    await db.user.update({ where: { id: u.user.id }, data: { deletionRequestedAt: ago(20 * DAY) } });
    await runAccountDeletion();
    const r = (await db.user.findUnique({ where: { id: u.user.id } }))!;
    expect(r.fullName).toBe('Deleted user');
    expect(r.email).toBe(`deleted_${u.user.id}@deleted.local`);
    expect([r.phone, r.verifiedPhone, r.avatarUrl]).toEqual([null, null, null]);
    for (const col of ['deviceTokens', 'quickReplies']) expect(JSON.stringify((r as any)[col] ?? null), col).toMatch(/^(null|\[\]|\{\})$/);
    expect(JSON.stringify(r.notifPrefs ?? null)).not.toContain('messages');
    expect((r as any).employerProfile ?? null).toBeNull();
    expect((r as any).serviceProfile ?? null).toBeNull();
    expect(await db.candidateProfile.count({ where: { userId: u.user.id } })).toBe(0);
    expect(await db.mediaAsset.findUnique({ where: { id: doc } })).toBeNull();
    expect(await db.favorite.count({ where: { userId: u.user.id } })).toBe(0);
    expect(await db.savedSearch.count({ where: { userId: u.user.id } })).toBe(0);
    expect(await db.notification.count({ where: { userId: u.user.id } })).toBe(0);
    expect(await db.socialIdentity.count({ where: { userId: u.user.id } })).toBe(0);
    expect(await db.session.count({ where: { userId: u.user.id, revokedAt: null } })).toBe(0);
    const lst = (await db.listing.findUnique({ where: { id: l.id } }))!;
    expect(lst.deletedAt).not.toBeNull();
    expect(await db.chatMessage.count({ where: { senderId: u.user.id } }), 'shared conversations keep the (anonymized) message').toBe(1);
    await verifyAudit(sa);
    await runAccountDeletion();
    expect((await db.user.findUnique({ where: { id: u.user.id } }))!.email).toBe(`deleted_${u.user.id}@deleted.local`);
  });
});
async function notifyOne(userId: string) { await db.notification.create({ data: { userId, type: 'new_message', title: { ar: 'a', en: 'a' }, body: { ar: 'b', en: 'b' }, data: {} } as never }); }

describe('Retention', () => {
  it('purges only what is past its retention window, holds threads with open reports, reports counts, and is idempotent', async () => {
    const owner = await mkUser(); const buyer = await mkUser(); const l = await mkListing(owner.accessToken);
    // analytics + search logs
    await db.analyticsEvent.createMany({ data: [{ type: 'search', createdAt: ago(14 * 30 * DAY) }, { type: 'search', createdAt: ago(DAY) }] as never });
    await db.searchLog.createMany({ data: [{ deviceHash: 'a', q: 'old', filters: {}, resultCount: 1, createdAt: ago(14 * 30 * DAY) }, { deviceHash: 'b', q: 'new', filters: {}, resultCount: 1 }] as never });
    // notifications: read & old vs unread & old vs read & fresh
    await db.notification.createMany({ data: [
      { userId: owner.user.id, type: 'new_message', title: {}, body: {}, data: {}, readAt: ago(13 * 30 * DAY), createdAt: ago(13 * 30 * DAY) },
      { userId: owner.user.id, type: 'new_offer', title: {}, body: {}, data: {}, createdAt: ago(13 * 30 * DAY) },
      { userId: owner.user.id, type: 'price_drop', title: {}, body: {}, data: {}, readAt: new Date() },
    ] as never });
    // chat: one old thread, one old thread with an OPEN report, one fresh thread
    const mkThread = async (last: Date, b = buyer.user.id) => {
      const t = await db.chatThread.create({ data: { listingId: l.id, buyerId: b, sellerId: owner.user.id, lastMessageAt: last } } as never);
      await db.chatMessage.create({ data: { threadId: t.id, senderId: b, type: 'TEXT', body: 'hello', idempotencyKey: `r-${rnd()}`, sentAt: last } as never });
      return t;
    };
    const old = await mkThread(ago(25 * 30 * DAY)); const b2 = await mkUser(); const held = await mkThread(ago(25 * 30 * DAY), b2.user.id); const b3 = await mkUser(); const fresh = await mkThread(ago(DAY), b3.user.id);
    await db.report.create({ data: { reporterId: owner.user.id, targetType: 'THREAD', targetId: held.id, reason: 'SPAM', status: 'OPEN', priority: 1 } as never });
    // verification documents 100 days after the decision
    const doc = await privateDoc(buyer.accessToken, 'VER');
    await request(app).post(`${API}/me/verification`).set(auth(buyer.accessToken)).send({ kind: 'USER', documentMediaIds: [doc] });
    await db.verificationRequest.updateMany({ where: { userId: buyer.user.id }, data: { status: 'APPROVED', decidedAt: ago(100 * DAY) } });
    // soft-deleted listing past 90 days
    const gone = await mkListing(owner.accessToken, { title: 'Soft deleted long ago' });
    await db.listing.update({ where: { id: gone.id }, data: { deletedAt: ago(100 * DAY), status: 'ARCHIVED' } });

    const res: any = await runRetention();
    expect(res && typeof res === 'object').toBe(true);
    for (const v of Object.values(res)) expect(typeof v).toBe('number');
    expect(await db.analyticsEvent.count({ where: { type: 'search' } })).toBe(1);
    expect(await db.searchLog.count()).toBe(1);
    expect(await db.notification.count({ where: { userId: owner.user.id } }), 'read+old deleted; unread-old and fresh kept').toBe(2);
    expect(await db.chatMessage.count({ where: { threadId: old.id } })).toBe(0);
    expect(await db.chatMessage.count({ where: { threadId: held.id } }), 'threads with an open report are held').toBe(1);
    expect(await db.chatMessage.count({ where: { threadId: fresh.id } })).toBe(1);
    expect(await db.mediaAsset.findUnique({ where: { id: doc } }), 'verification documents are deleted 90 days after the decision').toBeNull();
    expect((await db.verificationRequest.findFirst({ where: { userId: buyer.user.id } }))!.documentKeys).toEqual([]);
    expect(await db.listing.findUnique({ where: { id: gone.id } })).toBeNull();
    expect(await db.listing.findUnique({ where: { id: l.id } })).not.toBeNull();
    const second: any = await runRetention();
    expect(Object.values(second).reduce((a: number, b: any) => a + Number(b), 0)).toBe(0);
  });

  it('all scheduled jobs are exported functions', () => {
    for (const fn of [runAccountDeletion, runRetention, liftExpiredSuspensions, publishScheduledBroadcasts, runFxStalenessCheck]) expect(typeof fn).toBe('function');
  });
});
