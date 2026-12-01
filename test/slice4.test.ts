/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SLICE 4 TESTS — Rentals, Appointments, Hotels, Jobs / Candidates / CV, Business
 * (put this file at: test/slice4.test.ts)
 *
 * Written against the Slice 4 contract (action names follow the spec: ACCEPT/DECLINE/COUNTER/CANCEL/COMPLETE,
 * CONFIRM/PROPOSE/ACCEPT_PROPOSAL/NO_SHOW/USER_CONFIRM/DISPUTE, CONFIRM_STAY/DISPUTE/CANCEL).
 * If a test fails decide whether the CODE or the CONTRACT is wrong; never weaken an assertion just to get green.
 * Isolation: categories/places are created once in beforeAll; everything else is reset before every test.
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
import { isReviewEligible } from '../src/modules/bookings/review';
import { runAppointmentReminders, runConfirmWindow } from '../src/cron';
import { businessRole } from '../src/modules/business/permissions';

const API = '/api/v1';
const OK = [200, 201];
const DAY = 86400000;
const TZ = 'Africa/Khartoum';
const PHONE = '+249912345678';
const PHONE_DIGITS = '912345678';

// ─── helpers ─────────────────────────────────────────────────────────────────
const rnd = () => `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms));
const unwrap = (b: any) => b?.listing ?? b;
const listOf = (b: any): any[] => (Array.isArray(b) ? b : (b?.data ?? b?.items ?? []));
const setS = (key: string, value: unknown) => settings.set(key, value, { type: 'SYSTEM', id: 'test' });
const inDays = (n: number) => new Date(Date.now() + n * DAY);
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const khDate = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d);
const khWeekday = (d: Date) => new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short' }).format(d);
const khTime = (iso: string) => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso));
function nextKh(weekday: string, minAhead = 2): string {
  for (let i = minAhead; i < 21; i++) { const d = inDays(i); if (khWeekday(d) === weekday) return khDate(d); }
  throw new Error('no such weekday');
}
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
function noContactData(payload: unknown) {
  const s = JSON.stringify(payload); const keys = new Set<string>(); collectKeys(payload, keys);
  expect(s, 'phone digits leaked').not.toContain(PHONE_DIGITS);
  for (const k of ['phone', 'verifiedPhone', 'email', 'passwordHash']) expect(keys.has(k), `forbidden key ${k}`).toBe(false);
}

// ─── catalog fixture ─────────────────────────────────────────────────────────
let C: { cars: any; rentals: any; hotels: any; jobs: any; city: any };
const mkCategory = (data: Record<string, unknown>) => db.category.create({ data: { nameEn: 'Test', nameAr: 'اختبار', displayOrder: 0, isActive: true, ...data } as never });
const mkAttr = (categoryId: string, key: string, dataType: string, extra: Record<string, unknown> = {}) =>
  db.categoryAttribute.create({ data: { categoryId, attributeKey: key, labelEn: key, labelAr: key, dataType, isRequired: false, displayOrder: 0, ...extra } as never });
beforeAll(async () => {
  await clearTables();
  await db.$executeRawUnsafe(`TRUNCATE "CategoryAttribute","Category","Place" RESTART IDENTITY CASCADE`);
  C = {} as any;
  C.cars = await mkCategory({ slug: 't4-cars', nameEn: 'Cars', nameAr: 'سيارات' });
  C.rentals = await mkCategory({ slug: 't4-rentals', nameEn: 'Car rentals', nameAr: 'تأجير' });
  C.hotels = await mkCategory({ slug: 't4-hotels', nameEn: 'Hotels', nameAr: 'فنادق' });
  C.jobs = await mkCategory({ slug: 'jobs', nameEn: 'Jobs', nameAr: 'وظائف' });
  const opt = (v: string) => ({ value: v, labelEn: v, labelAr: v });
  await mkAttr(C.rentals.id, 'dailyRate', 'NUMBER');
  await mkAttr(C.rentals.id, 'deposit', 'NUMBER');
  await mkAttr(C.rentals.id, 'mileageCapKm', 'NUMBER');
  await mkAttr(C.rentals.id, 'withDriver', 'BOOLEAN');
  await mkAttr(C.rentals.id, 'conditions', 'TEXT');
  await mkAttr(C.hotels.id, 'capacity', 'NUMBER', { isFilterable: true });
  await mkAttr(C.hotels.id, 'pricePerNight', 'NUMBER', { isFilterable: true });
  await mkAttr(C.jobs.id, 'employmentType', 'SINGLE_SELECT', { isRequired: true, optionsList: ['full_time', 'part_time', 'contract', 'freelance', 'internship'].map(opt) });
  await mkAttr(C.jobs.id, 'salaryMin', 'NUMBER');
  await mkAttr(C.jobs.id, 'salaryMax', 'NUMBER');
  await mkAttr(C.jobs.id, 'deadline', 'DATE');
  await mkAttr(C.jobs.id, 'requirements', 'TEXT');
  await mkAttr(C.jobs.id, 'screeningQuestions', 'TEXT');
  C.city = await db.place.create({ data: { level: 'CITY', nameEn: 'Omdurman', nameAr: 'أم درمان' } as never });
});
beforeEach(async () => {
  await clearTables();
  await db.$executeRawUnsafe(`TRUNCATE "Booking","JobApplication","CandidateProfile","CvBuildRequest","BusinessStaff","BusinessProfile","SearchLog","Notification","ChatMessage","ChatThread","SavedSearch","Favorite" RESTART IDENTITY CASCADE`);
  settings.invalidate();
  await seedSettings();
  for (const [k, v] of Object.entries({ 'limits.activeListingsIndividual': 500, 'limits.activeListingsBusiness': 500, 'limits.listingsPerHour': 500, 'limits.listingsPerDay': 5000, 'limits.messagesPerMinute': 1000, 'limits.messagesPerMinutePerRecipient': 1000 })) await setS(k, v);
});

// ─── builders ────────────────────────────────────────────────────────────────
async function mkUser(opts: { phone?: boolean; verified?: boolean; caps?: string[]; language?: string } = {}) {
  if (opts.verified === false) {
    const { email, password } = await createTestUser({ email: `u_${rnd()}@test.com`, verified: false } as any);
    const login = await request(app).post(`${API}/auth/login`).send({ email, password, device: { id: 'd', name: 'd', os: 'test' } });
    return { user: login.body.user, accessToken: login.body.accessToken as string, email };
  }
  const u = await createAndLoginUser({ email: `u_${rnd()}@test.com` });
  const data: any = {};
  if (opts.phone !== false) data.phone = PHONE;
  if (opts.caps) data.capabilities = { set: opts.caps };
  if (opts.language) data.language = opts.language;
  if (Object.keys(data).length) { await db.user.update({ where: { id: u.user.id }, data }); invalidateUserSessions(u.user.id); }
  return u;
}
const baseListing = (over: Record<string, unknown> = {}) => {
  const t = `Listing ${rnd()}`;
  return { categoryId: C.cars.id, listingType: 'SALE', title: t, description: `Detailed description of ${t}, available now in Khartoum with all papers ready for viewing.`,
    price: 5000, currency: 'USD', isNegotiable: true, cityId: C.city.id, lat: 15.5, lng: 32.5, locationName: 'Omdurman', isApproxLocation: false,
    contactOptions: { call: true, whatsapp: true, chat: true }, dynamicAttributes: {}, isCustomOther: false, mediaIds: [] as string[], status: 'PUBLISH', ...over };
};
async function mkListing(token: string, over: Record<string, unknown> = {}) {
  const r = await request(app).post(`${API}/listings`).set(auth(token)).send(baseListing(over));
  expect(OK, `create failed: ${JSON.stringify(r.body)}`).toContain(r.status);
  return unwrap(r.body);
}
const mkRentalListing = (token: string, over: Record<string, unknown> = {}) =>
  mkListing(token, { categoryId: C.rentals.id, listingType: 'RENT', price: 80, dynamicAttributes: { dailyRate: 80, deposit: 200, mileageCapKm: 200, withDriver: false, conditions: 'No smoking' }, ...over });
const mkHotelListing = (token: string, over: Record<string, unknown> = {}) =>
  mkListing(token, { categoryId: C.hotels.id, dynamicAttributes: { capacity: 4, pricePerNight: 60 }, ...over });
async function superAdminToken() {
  const a = await createTestAdmin('SUPER_ADMIN'); const t = await loginAdmin(a.email); return t.accessToken as string;
}
const act = (path: string, token: string, body: Record<string, unknown>) => request(app).patch(`${API}${path}`).set(auth(token)).send(body);

// ═════════════════════════════════════════════════════════════════════════════
// RENTALS
// ═════════════════════════════════════════════════════════════════════════════
describe('Rentals: request creation', () => {
  it('creates a REQUESTED booking with a frozen terms snapshot and notifies the owner', async () => {
    const owner = await mkUser(); const renter = await mkUser();
    const l = await mkRentalListing(owner.accessToken, { title: 'Toyota Hilux rental terms test' });
    const r = await request(app).post(`${API}/listings/${l.id}/rental-requests`).set(auth(renter.accessToken))
      .send({ startDate: ymd(inDays(3)), endDate: ymd(inDays(6)), withDriver: true, pickupPreference: 'Airport', notes: 'Need it early' });
    expect(OK, JSON.stringify(r.body)).toContain(r.status);
    expect(r.body.status).toBe('REQUESTED');
    expect(r.body.kind).toBe('RENTAL');
    expect(r.body.listing).toMatchObject({ id: l.id });
    expect(r.body.counterpart.id).toBe(owner.user.id);
    const terms = r.body.details.termsSnapshot;
    expect(terms).toMatchObject({ currency: 'USD', dailyRate: 80, deposit: 200, mileageCapKm: 200, conditions: 'No smoking', title: 'Toyota Hilux rental terms test' });
    expect(terms.readableId).toMatch(/^MARBOU-\d{5,}$/);
    noContactData(r.body);
    await waitNotif(owner.user.id, 'rental_request');

    await request(app).patch(`${API}/listings/${l.id}`).set(auth(owner.accessToken)).send({ price: 999, title: 'Totally edited title for rental' });
    const again = await request(app).get(`${API}/rental-requests/${r.body.id}`).set(auth(renter.accessToken));
    expect(again.status).toBe(200);
    expect(again.body.details.termsSnapshot).toMatchObject({ dailyRate: 80, title: 'Toyota Hilux rental terms test' });
  });

  it('refuses: own listing, non-rental listing, bad dates, blocked users, unverified users, anonymous', async () => {
    const owner = await mkUser(); const renter = await mkUser();
    const l = await mkRentalListing(owner.accessToken);
    const post = (id: string, token: string | null, body: Record<string, unknown>) => {
      const q = request(app).post(`${API}/listings/${id}/rental-requests`); if (token) q.set(auth(token)); return q.send(body);
    };
    const good = { startDate: ymd(inDays(3)), endDate: ymd(inDays(5)) };
    const own = await post(l.id, owner.accessToken, good);
    expect([own.status, own.body.error.code]).toEqual([422, 'CANNOT_REQUEST_SELF']);
    const sale = await mkListing(owner.accessToken, { title: 'A car for sale not for rent' });
    const nr = await post(sale.id, renter.accessToken, good);
    expect(nr.status, 'a SALE listing must not accept rental requests').toBeGreaterThanOrEqual(400);
    expect(nr.status).toBeLessThan(500);
    for (const [name, body] of [
      ['past start', { startDate: ymd(inDays(-2)), endDate: ymd(inDays(2)) }],
      ['end before start', { startDate: ymd(inDays(5)), endDate: ymd(inDays(3)) }],
      ['end equals start', { startDate: ymd(inDays(5)), endDate: ymd(inDays(5)) }],
      ['over 365 days', { startDate: ymd(inDays(2)), endDate: ymd(inDays(400)) }],
      ['garbage', { startDate: 'tomorrow', endDate: 'later' }],
    ] as const) {
      const r = await post(l.id, renter.accessToken, body as any);
      expect([400, 422], `${name}: ${JSON.stringify(r.body)}`).toContain(r.status);
      expect(r.body.error.code).toBe('INVALID_DATES');
    }
    await request(app).post(`${API}/users/${owner.user.id}/block`).set(auth(renter.accessToken));
    const blocked = await post(l.id, renter.accessToken, good);
    expect([blocked.status, blocked.body.error.code]).toEqual([403, 'CANNOT_REQUEST_USER']);
    const unverified = await mkUser({ verified: false });
    const uv = await post(l.id, unverified.accessToken, good);
    expect([uv.status, uv.body.error.code]).toEqual([403, 'EMAIL_NOT_VERIFIED']);
    expect((await post(l.id, null, good)).status).toBe(401);
  });
});

describe('Rentals: transitions', () => {
  async function pending() {
    const owner = await mkUser(); const renter = await mkUser(); const outsider = await mkUser();
    const l = await mkRentalListing(owner.accessToken);
    const r = await request(app).post(`${API}/listings/${l.id}/rental-requests`).set(auth(renter.accessToken)).send({ startDate: ymd(inDays(3)), endDate: ymd(inDays(6)) });
    return { owner, renter, outsider, l, id: r.body.id as string };
  }
  it('counter → renter accepts → owner completes after the end date', async () => {
    const { owner, renter, id } = await pending();
    const c = await act(`/rental-requests/${id}`, owner.accessToken, { action: 'COUNTER', counter: { dailyRate: 70, deposit: 150, notes: 'Best price' } });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body.status).toBe('COUNTERED');
    expect(c.body.details.counter).toMatchObject({ dailyRate: 70 });
    await waitNotif(renter.user.id, 'rental_countered');
    const a = await act(`/rental-requests/${id}`, renter.accessToken, { action: 'ACCEPT' });
    expect(a.status).toBe(200);
    expect(a.body.status).toBe('ACCEPTED');
    await waitNotif(owner.user.id, 'rental_accepted');
    const early = await act(`/rental-requests/${id}`, owner.accessToken, { action: 'COMPLETE' });
    expect([early.status, early.body.error.code]).toEqual([422, 'NOT_ENDED_YET']);
    await db.booking.update({ where: { id }, data: { startsAt: inDays(-6), endsAt: inDays(-1) } });
    const done = await act(`/rental-requests/${id}`, owner.accessToken, { action: 'COMPLETE' });
    expect(done.status).toBe(200);
    expect(done.body.status).toBe('COMPLETED');
    expect(done.body.completedAt).toBeTruthy();
    await waitNotif(renter.user.id, 'rental_completed');
  });

  it('decline and cancel paths; terminal states are final', async () => {
    const a = await pending();
    expect((await act(`/rental-requests/${a.id}`, a.owner.accessToken, { action: 'DECLINE' })).body.status).toBe('DECLINED');
    const again = await act(`/rental-requests/${a.id}`, a.renter.accessToken, { action: 'CANCEL' });
    expect([again.status, again.body.error.code]).toEqual([409, 'INVALID_TRANSITION']);
    const b = await pending();
    const cancelled = await act(`/rental-requests/${b.id}`, b.renter.accessToken, { action: 'CANCEL' });
    expect(cancelled.body.status).toBe('CANCELLED');
    await waitNotif(b.owner.user.id, 'rental_cancelled');
  });

  it('wrong actor → 403 WRONG_ACTOR, outsiders → 404, wrong state → 409 INVALID_TRANSITION', async () => {
    const { owner, renter, outsider, id } = await pending();
    const w1 = await act(`/rental-requests/${id}`, renter.accessToken, { action: 'ACCEPT' });
    expect([w1.status, w1.body.error.code]).toEqual([403, 'WRONG_ACTOR']);
    const w2 = await act(`/rental-requests/${id}`, owner.accessToken, { action: 'CANCEL' });
    expect([w2.status, w2.body.error.code]).toEqual([403, 'WRONG_ACTOR']);
    expect((await act(`/rental-requests/${id}`, outsider.accessToken, { action: 'ACCEPT' })).status).toBe(404);
    expect((await request(app).get(`${API}/rental-requests/${id}`).set(auth(outsider.accessToken))).status).toBe(404);
    const s = await act(`/rental-requests/${id}`, owner.accessToken, { action: 'COMPLETE' });
    expect([s.status, s.body.error.code]).toEqual([409, 'INVALID_TRANSITION']);
    // the renter may not cancel once the owner has accepted (spec: ACCEPTED -> COMPLETE only)
    await act(`/rental-requests/${id}`, owner.accessToken, { action: 'ACCEPT' });
    const late = await act(`/rental-requests/${id}`, renter.accessToken, { action: 'CANCEL' });
    expect(late.status).toBeGreaterThanOrEqual(400);
    expect((await db.booking.findUnique({ where: { id } }))!.status).toBe('ACCEPTED');
  });

  it('two parallel accepts ⇒ exactly one wins, one notification', async () => {
    const { owner, renter, id } = await pending();
    const rs = await Promise.all([1, 2, 3].map(() => act(`/rental-requests/${id}`, owner.accessToken, { action: 'ACCEPT' })));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    rs.filter((r) => r.status !== 200).forEach((r) => expect(r.status).toBe(409));
    await settle(500);
    expect(await notifCount(renter.user.id, 'rental_accepted')).toBe(1);
  });

  it('lists by role with pagination; payloads carry no contact data', async () => {
    const owner = await mkUser(); const renter = await mkUser();
    const l = await mkRentalListing(owner.accessToken);
    for (let i = 0; i < 3; i++) await request(app).post(`${API}/listings/${l.id}/rental-requests`).set(auth(renter.accessToken)).send({ startDate: ymd(inDays(3 + i)), endDate: ymd(inDays(8 + i)) });
    const p1 = await request(app).get(`${API}/me/rental-requests`).query({ role: 'renter', limit: 2 }).set(auth(renter.accessToken));
    expect(listOf(p1.body)).toHaveLength(2);
    expect(p1.body.nextCursor).toBeTruthy();
    const p2 = await request(app).get(`${API}/me/rental-requests`).query({ role: 'renter', limit: 2, cursor: p1.body.nextCursor }).set(auth(renter.accessToken));
    expect(listOf(p2.body)).toHaveLength(1);
    expect(listOf((await request(app).get(`${API}/me/rental-requests`).query({ role: 'owner' }).set(auth(owner.accessToken))).body)).toHaveLength(3);
    expect(listOf((await request(app).get(`${API}/me/rental-requests`).query({ role: 'owner' }).set(auth(renter.accessToken))).body)).toHaveLength(0);
    noContactData(p1.body);
  });

  it('the audit hash chain stays valid after booking transitions', async () => {
    const { owner, renter, id } = await pending();
    await act(`/rental-requests/${id}`, owner.accessToken, { action: 'ACCEPT' });
    await act(`/rental-requests/${id}`, renter.accessToken, { action: 'CANCEL' }).catch(() => undefined);
    await settle(400);
    const admin = await superAdminToken();
    const v = await request(app).get(`${API}/admin/audit-logs/verify`).set(auth(admin));
    expect(v.status).toBe(200);
    expect(v.body.ok, JSON.stringify(v.body)).toBe(true);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// APPOINTMENTS
// ═════════════════════════════════════════════════════════════════════════════
const profile = (over: Record<string, unknown> = {}) => ({ name: 'Best Garage', services: [{ key: 'oil', nameEn: 'Oil change', nameAr: 'تغيير زيت', rate: 50 }],
  workingHours: { mon: [['09:00', '12:00']] }, slotMinutes: 60, capacityPerSlot: 2, timezone: TZ, isActive: true, ...over });
async function mkProvider(over: Record<string, unknown> = {}) {
  const p = await mkUser();
  const r = await request(app).put(`${API}/me/service-profile`).set(auth(p.accessToken)).send(profile(over));
  expect(OK, JSON.stringify(r.body)).toContain(r.status);
  return p;
}
const slots = async (providerId: string, date: string) => (await request(app).get(`${API}/providers/${providerId}/slots`).query({ date })).body as any[];
const book = (token: string, providerId: string, startsAt: string, extra: Record<string, unknown> = {}) =>
  request(app).post(`${API}/appointments`).set(auth(token)).send({ providerId, serviceKey: 'oil', startsAt, issue: 'Engine noise', ...extra });

describe('Appointments: service profile', () => {
  it('validates the profile and grants SERVICE_PROVIDER; public view has no contact data', async () => {
    const p = await mkUser();
    const put = (b: Record<string, unknown>) => request(app).put(`${API}/me/service-profile`).set(auth(p.accessToken)).send(b);
    for (const [name, bad] of [
      ['slotMinutes 10', profile({ slotMinutes: 10 })], ['slotMinutes 300', profile({ slotMinutes: 300 })],
      ['capacity 0', profile({ capacityPerSlot: 0 })], ['bad HH:mm', profile({ workingHours: { mon: [['9am', '12pm']] } })],
      ['end before start', profile({ workingHours: { mon: [['12:00', '09:00']] } })],
      ['overlapping ranges', profile({ workingHours: { mon: [['09:00', '12:00'], ['11:00', '14:00']] } })],
      ['unknown day', profile({ workingHours: { funday: [['09:00', '12:00']] } })], ['bad timezone', profile({ timezone: 'Mars/Base' })],
    ] as const) expect((await put(bad as any)).status, name).toBe(400);
    expect((await request(app).put(`${API}/me/service-profile`).send(profile())).status).toBe(401);
    expect((await put(profile())).status).toBe(200);
    expect((await db.user.findUnique({ where: { id: p.user.id } }))!.capabilities).toContain('SERVICE_PROVIDER');
    const pub = await request(app).get(`${API}/providers/${p.user.id}`);
    expect(pub.status).toBe(200);
    noContactData(pub.body);
    await put(profile({ isActive: false }));
    expect((await request(app).get(`${API}/providers/${p.user.id}`)).status).toBe(404);
  });
});

describe('Appointments: slots', () => {
  it('slots follow the provider timezone and weekday, capacity and validation rules', async () => {
    const p = await mkProvider({ workingHours: { mon: [['09:00', '12:00']] }, capacityPerSlot: 2 });
    const mon = nextKh('Mon'); const tue = nextKh('Tue');
    const s = await slots(p.user.id, mon);
    expect(s.map((x) => khTime(x.startsAt))).toEqual(['09:00', '10:00', '11:00']);
    s.forEach((x) => expect(x.remaining).toBe(2));
    expect(await slots(p.user.id, tue)).toEqual([]);
    const bad = (date: string) => request(app).get(`${API}/providers/${p.user.id}/slots`).query({ date });
    expect((await bad('not-a-date')).status).toBe(400);
    expect((await bad(ymd(inDays(-3)))).status).toBe(400);
    expect((await bad(ymd(inDays(90)))).status).toBe(400);
    expect((await request(app).get(`${API}/providers/${p.user.id}/slots`)).status).toBe(400);
  });

  it('a slot may not run past the end of the working range', async () => {
    const p = await mkProvider({ workingHours: { mon: [['08:00', '10:00']] }, slotMinutes: 90 });
    const s = await slots(p.user.id, nextKh('Mon'));
    expect(s.map((x) => khTime(x.startsAt))).toEqual(['08:00']);
  });

  it('early-morning slots (previous UTC day) are listed and bookable', async () => {
    const p = await mkProvider({ workingHours: { mon: [['00:00', '02:00']] }, slotMinutes: 30, capacityPerSlot: 1 });
    const u = await mkUser();
    const s = await slots(p.user.id, nextKh('Mon'));
    expect(s.map((x) => khTime(x.startsAt))).toEqual(['00:00', '00:30', '01:00', '01:30']);
    const r = await book(u.accessToken, p.user.id, s[1].startsAt);
    expect(OK, JSON.stringify(r.body)).toContain(r.status);
  });
});

describe('Appointments: booking', () => {
  it('books a valid slot, capacity shrinks and the slot disappears when full', async () => {
    const p = await mkProvider({ capacityPerSlot: 1 }); const u1 = await mkUser(); const u2 = await mkUser();
    const date = nextKh('Mon'); const s = await slots(p.user.id, date);
    const first = await book(u1.accessToken, p.user.id, s[0].startsAt, { vehicleInfo: 'Toyota Corolla 2015' });
    expect(OK, JSON.stringify(first.body)).toContain(first.status);
    expect(first.body).toMatchObject({ kind: 'APPOINTMENT', status: 'REQUESTED' });
    expect(first.body.counterpart.id).toBe(p.user.id);
    noContactData(first.body);
    await waitNotif(p.user.id, 'appointment_requested');
    const after = await slots(p.user.id, date);
    expect(after.map((x) => x.startsAt)).not.toContain(s[0].startsAt);
    const full = await book(u2.accessToken, p.user.id, s[0].startsAt);
    expect([full.status, full.body.error.code]).toEqual([422, 'INVALID_SLOT']);   // a full slot is no longer a valid slot
  });

  it('two parallel requests on a capacity-1 slot ⇒ exactly one succeeds, the other is 409 SLOT_FULL', async () => {
    const p = await mkProvider({ capacityPerSlot: 1 });
    const users = await Promise.all([mkUser(), mkUser(), mkUser()]);
    const s = await slots(p.user.id, nextKh('Mon'));
    const rs = await Promise.all(users.map((u) => book(u.accessToken, p.user.id, s[0].startsAt)));
    expect(rs.filter((r) => OK.includes(r.status))).toHaveLength(1);
    rs.filter((r) => !OK.includes(r.status)).forEach((r) => { expect(r.status).toBe(409); expect(r.body.error.code).toBe('SLOT_FULL'); });
    expect(await db.booking.count({ where: { providerId: p.user.id, kind: 'APPOINTMENT' } })).toBe(1);
  });

  it('refuses: off-grid time, own profile, blocked, unverified, >5 images, foreign image; images get attached', async () => {
    const p = await mkProvider(); const u = await mkUser(); const other = await mkUser();
    const s = await slots(p.user.id, nextKh('Mon'));
    const off = new Date(new Date(s[0].startsAt).getTime() + 17 * 60000).toISOString();
    const o = await book(u.accessToken, p.user.id, off);
    expect([o.status, o.body.error.code]).toEqual([422, 'INVALID_SLOT']);
    const own = await book(p.accessToken, p.user.id, s[0].startsAt);
    expect([own.status, own.body.error.code]).toEqual([422, 'CANNOT_REQUEST_SELF']);
    const unv = await mkUser({ verified: false });
    expect((await book(unv.accessToken, p.user.id, s[0].startsAt)).status).toBe(403);
    const up = async (token: string) => {
      const buf = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#336699' } }).jpeg().toBuffer();
      const r = await request(app).post(`${API}/media/images`).query({ purpose: 'listing' }).set(auth(token)).attach('file', buf, { filename: 'a.jpg', contentType: 'image/jpeg' });
      return r.body.id as string;
    };
    const mine = await up(u.accessToken); const foreign = await up(other.accessToken);
    expect((await book(u.accessToken, p.user.id, s[0].startsAt, { imageMediaIds: [foreign] })).status).toBe(400);
    const six = await Promise.all([1, 2, 3, 4, 5, 6].map(() => up(u.accessToken)));
    expect((await book(u.accessToken, p.user.id, s[0].startsAt, { imageMediaIds: six })).status).toBe(400);
    const ok = await book(u.accessToken, p.user.id, s[0].startsAt, { imageMediaIds: [mine] });
    expect(OK, JSON.stringify(ok.body)).toContain(ok.status);
    expect((await db.mediaAsset.findUnique({ where: { id: mine } }))!.attachedAt).not.toBeNull();
    expect((await db.mediaAsset.findUnique({ where: { id: foreign } }))!.attachedAt).toBeNull();
    await request(app).post(`${API}/users/${p.user.id}/block`).set(auth(u.accessToken));
    const blocked = await book(u.accessToken, p.user.id, s[1].startsAt);
    expect([blocked.status, blocked.body.error.code]).toEqual([403, 'CANNOT_REQUEST_USER']);
  });
});

describe('Appointments: transitions', () => {
  async function requested() {
    const p = await mkProvider(); const u = await mkUser(); const outsider = await mkUser();
    const s = await slots(p.user.id, nextKh('Mon'));
    const r = await book(u.accessToken, p.user.id, s[0].startsAt);
    return { p, u, outsider, s, id: r.body.id as string };
  }
  it('confirm → complete (only after the start) → user confirms; review eligibility follows', async () => {
    const { p, u, id } = await requested();
    const c = await act(`/appointments/${id}`, p.accessToken, { action: 'CONFIRM' });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body.status).toBe('CONFIRMED');
    await waitNotif(u.user.id, 'appointment_confirmed');
    const early = await act(`/appointments/${id}`, p.accessToken, { action: 'COMPLETE' });
    expect([early.status, early.body.error.code]).toEqual([422, 'NOT_STARTED_YET']);
    await db.booking.update({ where: { id }, data: { startsAt: new Date(Date.now() - 3 * 3600000), endsAt: new Date(Date.now() - 2 * 3600000) } });
    const done = await act(`/appointments/${id}`, p.accessToken, { action: 'COMPLETE' });
    expect(done.body.status).toBe('COMPLETED');
    expect(done.body.completedAt).toBeTruthy();
    expect(isReviewEligible((await db.booking.findUnique({ where: { id } }))! as any)).toBe(false);
    const ok = await act(`/appointments/${id}`, u.accessToken, { action: 'USER_CONFIRM' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.confirmedAt).toBeTruthy();
    expect(isReviewEligible((await db.booking.findUnique({ where: { id } }))! as any)).toBe(true);
  });

  it('dispute works inside the confirm window and is refused after it', async () => {
    const a = await requested();
    await act(`/appointments/${a.id}`, a.p.accessToken, { action: 'CONFIRM' });
    await db.booking.update({ where: { id: a.id }, data: { startsAt: inDays(-1), endsAt: inDays(-1) } });
    await act(`/appointments/${a.id}`, a.p.accessToken, { action: 'COMPLETE' });
    const d = await act(`/appointments/${a.id}`, a.u.accessToken, { action: 'DISPUTE' });
    expect(d.body.status).toBe('DISPUTED');
    expect(d.body.disputedAt).toBeTruthy();
    expect(isReviewEligible((await db.booking.findUnique({ where: { id: a.id } }))! as any)).toBe(false);

    const b = await requested();
    await act(`/appointments/${b.id}`, b.p.accessToken, { action: 'CONFIRM' });
    await db.booking.update({ where: { id: b.id }, data: { startsAt: inDays(-6), endsAt: inDays(-6) } });
    await act(`/appointments/${b.id}`, b.p.accessToken, { action: 'COMPLETE' });
    await db.booking.update({ where: { id: b.id }, data: { completedAt: new Date(Date.now() - 100 * 3600000) } });
    const late = await act(`/appointments/${b.id}`, b.u.accessToken, { action: 'DISPUTE' });
    expect(late.status).toBeGreaterThanOrEqual(400);
    expect(late.status).toBeLessThan(500);
    expect((await db.booking.findUnique({ where: { id: b.id } }))!.disputedAt).toBeNull();
    expect(isReviewEligible((await db.booking.findUnique({ where: { id: b.id } }))! as any)).toBe(true);   // window lapsed, no dispute
  });

  it('propose → accept proposal moves the appointment; accepting without a proposal changes nothing', async () => {
    const { p, u, s, id } = await requested();
    const premature = await act(`/appointments/${id}`, u.accessToken, { action: 'ACCEPT_PROPOSAL' });
    expect(premature.status).toBeGreaterThanOrEqual(400);
    expect(premature.status).toBeLessThan(500);
    const untouched = (await db.booking.findUnique({ where: { id } }))!;
    expect([untouched.status, untouched.startsAt.toISOString()]).toEqual(['REQUESTED', new Date(s[0].startsAt).toISOString()]);
    const bad = await act(`/appointments/${id}`, p.accessToken, { action: 'PROPOSE', proposedStartsAt: new Date(new Date(s[1].startsAt).getTime() + 7 * 60000).toISOString() });
    expect([bad.status, bad.body.error.code]).toEqual([422, 'INVALID_SLOT']);
    const pr = await act(`/appointments/${id}`, p.accessToken, { action: 'PROPOSE', proposedStartsAt: s[1].startsAt });
    expect(pr.status, JSON.stringify(pr.body)).toBe(200);
    expect(pr.body.status).toBe('RESCHEDULE_PROPOSED');
    await waitNotif(u.user.id, 'appointment_reschedule');
    const acc = await act(`/appointments/${id}`, u.accessToken, { action: 'ACCEPT_PROPOSAL' });
    expect(acc.body.status).toBe('CONFIRMED');
    expect(new Date(acc.body.startsAt).toISOString()).toBe(new Date(s[1].startsAt).toISOString());
  });

  it('decline, cancel (either side), no-show; actor and participant rules', async () => {
    const a = await requested();
    const w = await act(`/appointments/${a.id}`, a.u.accessToken, { action: 'CONFIRM' });
    expect([w.status, w.body.error.code]).toEqual([403, 'WRONG_ACTOR']);
    expect((await act(`/appointments/${a.id}`, a.outsider.accessToken, { action: 'CONFIRM' })).status).toBe(404);
    expect((await request(app).get(`${API}/appointments/${a.id}`).set(auth(a.outsider.accessToken))).status).toBe(404);
    expect((await act(`/appointments/${a.id}`, a.p.accessToken, { action: 'DECLINE' })).body.status).toBe('DECLINED');
    const b = await requested();
    expect((await act(`/appointments/${b.id}`, b.u.accessToken, { action: 'CANCEL' })).body.status).toBe('CANCELLED');
    await waitNotif(b.p.user.id, 'appointment_cancelled');
    const c = await requested();
    await act(`/appointments/${c.id}`, c.p.accessToken, { action: 'CONFIRM' });
    await db.booking.update({ where: { id: c.id }, data: { startsAt: new Date(Date.now() - 3600000), endsAt: new Date(Date.now() - 60000) } });
    expect((await act(`/appointments/${c.id}`, c.p.accessToken, { action: 'NO_SHOW' })).body.status).toBe('NO_SHOW');
    const lists = await request(app).get(`${API}/me/appointments`).query({ role: 'provider' }).set(auth(a.p.accessToken));
    expect(listOf(lists.body).length).toBeGreaterThanOrEqual(1);
  });

  it('reminders: 24 h and 2 h before, each exactly once', async () => {
    const { p, u, id } = await requested();
    await act(`/appointments/${id}`, p.accessToken, { action: 'CONFIRM' });
    await db.booking.update({ where: { id }, data: { startsAt: new Date(Date.now() + 23 * 3600000), endsAt: new Date(Date.now() + 24 * 3600000) } });
    await runAppointmentReminders(); await runAppointmentReminders();
    expect(await notifCount(u.user.id, 'appointment_reminder_24h')).toBe(1);
    expect(await notifCount(u.user.id, 'appointment_reminder_2h')).toBe(0);
    await db.booking.update({ where: { id }, data: { startsAt: new Date(Date.now() + 90 * 60000), endsAt: new Date(Date.now() + 150 * 60000) } });
    await runAppointmentReminders(); await runAppointmentReminders();
    expect(await notifCount(u.user.id, 'appointment_reminder_2h')).toBe(1);
    expect(await notifCount(u.user.id, 'appointment_reminder_24h')).toBe(1);
  });

  it('confirm-window cron opens the review once for undisputed completed appointments', async () => {
    const a = await requested(); const b = await requested();
    for (const x of [a, b]) {
      await act(`/appointments/${x.id}`, x.p.accessToken, { action: 'CONFIRM' });
      await db.booking.update({ where: { id: x.id }, data: { startsAt: inDays(-6), endsAt: inDays(-6) } });
      await act(`/appointments/${x.id}`, x.p.accessToken, { action: 'COMPLETE' });
      await db.booking.update({ where: { id: x.id }, data: { completedAt: new Date(Date.now() - 80 * 3600000) } });
    }
    await db.booking.update({ where: { id: b.id }, data: { disputedAt: new Date() } });
    await runConfirmWindow(); await runConfirmWindow();
    expect(await notifCount(a.u.user.id, 'appointment_review_open')).toBe(1);
    expect(await notifCount(b.u.user.id, 'appointment_review_open')).toBe(0);
    expect(((await db.booking.findUnique({ where: { id: a.id } }))!.details as any).reviewOpen).toBe(true);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// HOTELS
// ═════════════════════════════════════════════════════════════════════════════
describe('Hotels: inquiries', () => {
  const inquire = (token: string, listingId: string, over: Record<string, unknown> = {}) =>
    request(app).post(`${API}/listings/${listingId}/inquiries`).set(auth(token)).send({ checkIn: ymd(inDays(5)), checkOut: ymd(inDays(8)), guests: 2, message: 'Do you have a quiet room?', ...over });
  it('creates SENT inquiries and refuses invalid ones', async () => {
    const host = await mkUser(); const guest = await mkUser();
    const h = await mkHotelListing(host.accessToken, { title: 'Nile View Hotel inquiry test' });
    const r = await inquire(guest.accessToken, h.id);
    expect(OK, JSON.stringify(r.body)).toContain(r.status);
    expect(r.body).toMatchObject({ kind: 'INQUIRY', status: 'SENT' });
    expect(r.body.counterpart.id).toBe(host.user.id);
    noContactData(r.body);
    await waitNotif(host.user.id, 'inquiry_received');
    expect((await inquire(guest.accessToken, h.id, { guests: 9 })).status).toBe(400);
    expect((await inquire(guest.accessToken, h.id, { guests: 0 })).status).toBe(400);
    expect((await inquire(guest.accessToken, h.id, { checkIn: ymd(inDays(-1)) })).status).toBe(400);
    expect((await inquire(guest.accessToken, h.id, { checkIn: ymd(inDays(9)), checkOut: ymd(inDays(8)) })).status).toBe(400);
    const own = await inquire(host.accessToken, h.id);
    expect([own.status, own.body.error.code]).toEqual([422, 'CANNOT_REQUEST_SELF']);
    const car = await mkListing(host.accessToken, { title: 'Just a car not a hotel' });
    expect((await inquire(guest.accessToken, car.id)).status).toBeGreaterThanOrEqual(400);
    const unv = await mkUser({ verified: false });
    expect((await inquire(unv.accessToken, h.id)).status).toBe(403);
    await request(app).post(`${API}/users/${host.user.id}/block`).set(auth(guest.accessToken));
    const b = await inquire(guest.accessToken, h.id);
    expect([b.status, b.body.error.code]).toEqual([403, 'CANNOT_REQUEST_USER']);
  });

  it('confirm-stay (host, on/after check-in) → dispute window → review eligibility', async () => {
    const host = await mkUser(); const guest = await mkUser(); const outsider = await mkUser();
    const h = await mkHotelListing(host.accessToken);
    const id = (await inquire(guest.accessToken, h.id)).body.id as string;
    expect(isReviewEligible((await db.booking.findUnique({ where: { id } }))! as any)).toBe(false);
    const wrong = await act(`/inquiries/${id}`, guest.accessToken, { action: 'CONFIRM_STAY' });
    expect([wrong.status, wrong.body.error.code]).toEqual([403, 'WRONG_ACTOR']);
    expect((await act(`/inquiries/${id}`, outsider.accessToken, { action: 'CONFIRM_STAY' })).status).toBe(404);
    const early = await act(`/inquiries/${id}`, host.accessToken, { action: 'CONFIRM_STAY' });
    expect([early.status, early.body.error.code]).toEqual([422, 'NOT_STARTED_YET']);
    await db.booking.update({ where: { id }, data: { startsAt: inDays(-1), endsAt: inDays(2) } });
    const ok = await act(`/inquiries/${id}`, host.accessToken, { action: 'CONFIRM_STAY' });
    expect(ok.body.status).toBe('CONFIRMED_STAY');
    expect(ok.body.confirmedAt).toBeTruthy();
    await waitNotif(guest.user.id, 'stay_confirmed');
    expect(isReviewEligible((await db.booking.findUnique({ where: { id } }))! as any)).toBe(true);
    const d = await act(`/inquiries/${id}`, guest.accessToken, { action: 'DISPUTE' });
    expect(d.body.status).toBe('DISPUTED');
    await waitNotif(host.user.id, 'stay_disputed');
    expect(isReviewEligible((await db.booking.findUnique({ where: { id } }))! as any)).toBe(false);
  });

  it('dispute after the window is refused; guest cancels while SENT; host cannot cancel; lists by role', async () => {
    const host = await mkUser(); const guest = await mkUser();
    const h = await mkHotelListing(host.accessToken);
    const a = (await inquire(guest.accessToken, h.id)).body.id as string;
    await db.booking.update({ where: { id: a }, data: { startsAt: inDays(-5), endsAt: inDays(-3) } });
    await act(`/inquiries/${a}`, host.accessToken, { action: 'CONFIRM_STAY' });
    await db.booking.update({ where: { id: a }, data: { confirmedAt: new Date(Date.now() - 100 * 3600000) } });
    const late = await act(`/inquiries/${a}`, guest.accessToken, { action: 'DISPUTE' });
    expect(late.status).toBeGreaterThanOrEqual(400);
    expect(late.status).toBeLessThan(500);
    const b = (await inquire(guest.accessToken, h.id, { checkIn: ymd(inDays(10)), checkOut: ymd(inDays(12)) })).body.id as string;
    const hostCancel = await act(`/inquiries/${b}`, host.accessToken, { action: 'CANCEL' });
    expect([hostCancel.status, hostCancel.body.error.code]).toEqual([403, 'WRONG_ACTOR']);
    expect((await act(`/inquiries/${b}`, guest.accessToken, { action: 'CANCEL' })).body.status).toBe('CANCELLED');
    expect(listOf((await request(app).get(`${API}/me/inquiries`).query({ role: 'host' }).set(auth(host.accessToken))).body)).toHaveLength(2);
    expect(listOf((await request(app).get(`${API}/me/inquiries`).query({ role: 'guest' }).set(auth(guest.accessToken))).body)).toHaveLength(2);
  });
});

describe('Hotels: availability and the dormant reservation engine', () => {
  it('owner replaces blocks; public read is sorted; validation and permissions', async () => {
    const host = await mkUser(); const other = await mkUser();
    const h = await mkHotelListing(host.accessToken);
    const put = (token: string, blocks: unknown) => request(app).put(`${API}/listings/${h.id}/availability`).set(auth(token)).send({ blocks });
    const b1 = { from: ymd(inDays(20)), to: ymd(inDays(25)), note: 'Renovation' }; const b0 = { from: ymd(inDays(5)), to: ymd(inDays(7)) };
    expect((await put(host.accessToken, [b1, b0])).status).toBe(200);
    const got = await request(app).get(`${API}/listings/${h.id}/availability`).query({ from: ymd(inDays(1)), to: ymd(inDays(60)) });
    expect(got.status).toBe(200);
    const list = listOf(got.body);
    expect(list).toHaveLength(2);
    expect(new Date(list[0].from).getTime()).toBeLessThan(new Date(list[1].from).getTime());
    expect(list[1].note).toBe('Renovation');
    expect((await put(host.accessToken, [b0])).status).toBe(200);
    expect(listOf((await request(app).get(`${API}/listings/${h.id}/availability`).query({ from: ymd(inDays(1)), to: ymd(inDays(60)) })).body)).toHaveLength(1);
    expect((await put(other.accessToken, [b0])).status).toBe(404);
    expect((await request(app).put(`${API}/listings/${h.id}/availability`).send({ blocks: [] })).status).toBe(401);
    expect((await put(host.accessToken, [{ from: ymd(inDays(9)), to: ymd(inDays(5)) }])).status).toBe(400);
    expect((await put(host.accessToken, [{ from: ymd(inDays(5)), to: ymd(inDays(9)) }, { from: ymd(inDays(8)), to: ymd(inDays(12)) }])).status).toBe(400);
    expect((await put(host.accessToken, Array.from({ length: 101 }, (_, i) => ({ from: ymd(inDays(1 + i * 3)), to: ymd(inDays(2 + i * 3)) })))).status).toBe(400);
    expect((await request(app).get(`${API}/listings/${h.id}/availability`).query({ from: ymd(inDays(1)), to: ymd(inDays(500)) })).status).toBe(400);
  });

  it('POST /listings/:id/reservations is hidden while the engine flag is off', async () => {
    const host = await mkUser(); const guest = await mkUser();
    const h = await mkHotelListing(host.accessToken);
    const r = await request(app).post(`${API}/listings/${h.id}/reservations`).set(auth(guest.accessToken)).send({});
    expect(r.status).toBe(404);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// JOBS
// ═════════════════════════════════════════════════════════════════════════════
const jobBody = (over: Record<string, unknown> = {}) => ({ title: `Driver wanted ${rnd()}`, description: 'We need an experienced driver for our logistics company in Khartoum, full time.', employmentType: 'full_time', salaryMin: 300, salaryMax: 500, currency: 'USD', cityId: C?.city?.id, locationName: 'Khartoum', requirements: 'Valid licence', ...over });
async function mkEmployer() {
  const e = await mkUser();
  const r = await request(app).put(`${API}/me/employer-profile`).set(auth(e.accessToken)).send({ companyName: 'Nile Logistics', description: 'Freight company', website: 'https://nile.example' });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return e;
}
async function mkJob(token: string, over: Record<string, unknown> = {}) {
  const r = await request(app).post(`${API}/jobs`).set(auth(token)).send(jobBody(over));
  expect(OK, JSON.stringify(r.body)).toContain(r.status);
  return unwrap(r.body);
}
const candBody = (over: Record<string, unknown> = {}) => ({ city: 'Khartoum', summary: 'Experienced driver', hasDrivingLicense: true,
  education: [{ institution: 'Khartoum Technical', degree: 'Diploma', from: '2010', to: '2013' }],
  experience: [{ company: 'ABC', title: 'Driver', from: '2014', to: '2020', description: 'Long distance' }],
  skills: ['driving', 'navigation'], languages: [{ name: 'Arabic', level: 'NATIVE' }, { name: 'English', level: 'INTERMEDIATE' }], ...over });
async function mkCandidate(over: Record<string, unknown> = {}) {
  const c = await mkUser();
  const r = await request(app).put(`${API}/me/candidate-profile`).set(auth(c.accessToken)).send(candBody(over));
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return c;
}
async function privateDoc(token: string) {
  const r = await request(app).post(`${API}/media/documents`).set(auth(token)).attach('file', Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n'), { filename: 'cv.pdf', contentType: 'application/pdf' });
  expect(OK, JSON.stringify(r.body)).toContain(r.status);
  return r.body.id as string;
}
const addDoc = (token: string, mediaId: string, slot: string) => request(app).post(`${API}/me/candidate-profile/documents`).set(auth(token)).send({ mediaId, slot });

describe('Jobs: employer and job posting', () => {
  it('employer profile grants EMPLOYER; jobs need the capability and valid fields', async () => {
    const plain = await mkUser();
    const denied = await request(app).post(`${API}/jobs`).set(auth(plain.accessToken)).send(jobBody());
    expect([denied.status, denied.body.error.code]).toEqual([403, 'CAPABILITY_REQUIRED']);
    const e = await mkEmployer();
    expect((await db.user.findUnique({ where: { id: e.user.id } }))!.capabilities).toContain('EMPLOYER');
    expect((await request(app).get(`${API}/me/employer-profile`).set(auth(e.accessToken))).body.companyName).toBe('Nile Logistics');
    const post = (b: Record<string, unknown>) => request(app).post(`${API}/jobs`).set(auth(e.accessToken)).send(jobBody(b));
    expect((await post({ salaryMin: 900, salaryMax: 100 })).status).toBe(400);
    expect((await post({ deadline: ymd(inDays(-2)) })).status).toBe(400);
    expect((await post({ employmentType: 'astronaut' })).status).toBe(400);
    expect((await request(app).post(`${API}/jobs`).send(jobBody())).status).toBe(401);
  });

  it('expiry follows the deadline (or 30 days); jobs show up in /jobs and search but not in other lists', async () => {
    const e = await mkEmployer();
    const withDeadline = await mkJob(e.accessToken, { title: 'Deadline job zzjob', deadline: ymd(inDays(10)) });
    const noDeadline = await mkJob(e.accessToken, { title: 'Open ended job zzjob' });
    const car = await mkListing(e.accessToken, { title: 'A car zzjob for sale here' });
    const d1 = ((await db.listing.findUnique({ where: { id: withDeadline.id } }))!.expiresAt!.getTime() - Date.now()) / DAY;
    expect(d1).toBeGreaterThan(9); expect(d1).toBeLessThan(11.2);
    const d2 = ((await db.listing.findUnique({ where: { id: noDeadline.id } }))!.expiresAt!.getTime() - Date.now()) / DAY;
    expect(d2).toBeGreaterThan(29); expect(d2).toBeLessThan(31);
    expect((await db.listing.findUnique({ where: { id: withDeadline.id } }))!.listingType).toBe('JOB');
    const list = await request(app).get(`${API}/jobs`).query({ q: 'zzjob' });
    expect(list.status).toBe(200);
    const ids = (list.body.items ?? listOf(list.body)).map((x: any) => x.id);
    expect(ids).toEqual(expect.arrayContaining([withDeadline.id, noDeadline.id]));
    expect(ids).not.toContain(car.id);
    const mine = await request(app).get(`${API}/me/jobs`).set(auth(e.accessToken));
    expect(listOf(mine.body).map((x) => x.id).sort()).toEqual([withDeadline.id, noDeadline.id].sort());
    noContactData(list.body);
  });

  it('job aliases: GET/PATCH/DELETE /jobs/:id and POST /jobs/:id/renew (owner only)', async () => {
    const e = await mkEmployer(); const other = await mkEmployer();
    const j = await mkJob(e.accessToken, { title: 'Alias job original title' });
    const got = await request(app).get(`${API}/jobs/${j.id}`);
    expect(got.status).toBe(200);
    expect(got.body.id).toBe(j.id);
    noContactData(got.body);
    const p = await request(app).patch(`${API}/jobs/${j.id}`).set(auth(e.accessToken)).send({ title: 'Alias job edited title' });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect((await db.listing.findUnique({ where: { id: j.id } }))!.title).toBe('Alias job edited title');
    expect([403, 404]).toContain((await request(app).patch(`${API}/jobs/${j.id}`).set(auth(other.accessToken)).send({ title: 'Hijack attempt title' })).status);
    await db.listing.update({ where: { id: j.id }, data: { expiresAt: inDays(3) } });
    expect(OK).toContain((await request(app).post(`${API}/jobs/${j.id}/renew`).set(auth(e.accessToken))).status);
    expect((await db.listing.findUnique({ where: { id: j.id } }))!.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 20 * DAY);
    const nonJob = await mkListing(e.accessToken, { title: 'Not a job at all here' });
    expect((await request(app).get(`${API}/jobs/${nonJob.id}`)).status).toBe(404);
    expect([200, 204]).toContain((await request(app).delete(`${API}/jobs/${j.id}`).set(auth(e.accessToken))).status);
    expect((await request(app).get(`${API}/jobs/${j.id}`)).status).toBe(404);
  });

  it('job alerts are saved searches forced to type JOB and notify on new matching jobs', async () => {
    const e = await mkEmployer(); const seeker = await mkUser();
    const carSearch = await request(app).post(`${API}/saved-searches`).set(auth(seeker.accessToken)).send({ name: 'cars', query: { q: 'zzalert' } });
    expect(OK).toContain(carSearch.status);
    const c = await request(app).post(`${API}/job-alerts`).set(auth(seeker.accessToken)).send({ name: 'Drivers', query: { q: 'zzalert' } });
    expect(OK, JSON.stringify(c.body)).toContain(c.status);
    expect((await db.savedSearch.findUnique({ where: { id: c.body.id } }))!.query).toMatchObject({ type: 'JOB' });
    const list = await request(app).get(`${API}/job-alerts`).set(auth(seeker.accessToken));
    expect(listOf(list.body).map((x) => x.id)).toEqual([c.body.id]);
    await mkJob(e.accessToken, { title: 'Senior driver zzalert wanted now' });
    await waitNotif(seeker.user.id, 'saved_search_match');
    expect((await request(app).patch(`${API}/job-alerts/${c.body.id}`).set(auth(seeker.accessToken)).send({ name: 'Renamed' })).status).toBe(200);
    expect((await request(app).patch(`${API}/job-alerts/${c.body.id}`).set(auth(e.accessToken)).send({ name: 'x' })).status).toBe(404);
    expect((await request(app).delete(`${API}/job-alerts/${c.body.id}`).set(auth(seeker.accessToken))).status).toBeLessThan(300);
  });
});

describe('Jobs: candidate profile, documents, CV', () => {
  it('profile validation, ownership, CANDIDATE capability', async () => {
    const c = await mkUser();
    const put = (b: Record<string, unknown>) => request(app).put(`${API}/me/candidate-profile`).set(auth(c.accessToken)).send(b);
    expect((await put(candBody({ languages: [{ name: 'Arabic', level: 'GODLIKE' }] }))).status).toBe(400);
    expect((await put(candBody({ skills: Array.from({ length: 31 }, (_, i) => `s${i}`) }))).status).toBe(400);
    expect((await put(candBody({ education: [{ institution: 'x' }] }))).status).toBe(400);
    expect((await put(candBody())).status).toBe(200);
    expect((await db.user.findUnique({ where: { id: c.user.id } }))!.capabilities).toContain('CANDIDATE');
    expect((await request(app).get(`${API}/me/candidate-profile`).set(auth(c.accessToken))).body.skills).toEqual(['driving', 'navigation']);
    const other = await mkUser();
    expect((await request(app).get(`${API}/me/candidate-profile`).set(auth(other.accessToken))).status).toBe(404);
    const pub = await request(app).get(`${API}/users/${c.user.id}`);
    expect(JSON.stringify(pub.body)).not.toContain('Khartoum Technical');
    expect((await request(app).get(`${API}/me/candidate-profile`)).status).toBe(401);
  });

  it('documents: private assets only, ≤5 certificates, attached (survive orphan cleanup), removal deletes unreferenced assets', async () => {
    const c = await mkCandidate();
    const pubImg = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#aa3333' } }).jpeg().toBuffer();
    const pub = await request(app).post(`${API}/media/images`).query({ purpose: 'listing' }).set(auth(c.accessToken)).attach('file', pubImg, { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect((await addDoc(c.accessToken, pub.body.id, 'CV')).status).toBe(400);
    const cv = await privateDoc(c.accessToken);
    expect((await addDoc(c.accessToken, cv, 'CV')).status).toBe(200);
    const foreign = await privateDoc((await mkUser()).accessToken);
    expect((await addDoc(c.accessToken, foreign, 'CV')).status).toBe(400);
    const { cleanupOrphanMedia } = await import('../src/modules/media/service');
    await db.mediaAsset.update({ where: { id: cv }, data: { createdAt: new Date(Date.now() - 30 * 3600000) } });
    await cleanupOrphanMedia();
    expect(await db.mediaAsset.findUnique({ where: { id: cv } }), 'candidate documents must be attached, not orphans').not.toBeNull();
    for (let i = 0; i < 5; i++) expect((await addDoc(c.accessToken, await privateDoc(c.accessToken), 'CERTIFICATE')).status).toBe(200);
    expect((await addDoc(c.accessToken, await privateDoc(c.accessToken), 'CERTIFICATE')).status).toBeGreaterThanOrEqual(400);
    expect([200, 204]).toContain((await request(app).delete(`${API}/me/candidate-profile/documents/${cv}`).set(auth(c.accessToken))).status);
    expect(await db.mediaAsset.findUnique({ where: { id: cv } })).toBeNull();
    expect((await request(app).delete(`${API}/me/candidate-profile/documents/${cv}`).set(auth(c.accessToken))).status).toBe(404);
  });

  it('cv.html: three layouts, escaping, RTL for Arabic, no-store, auth required', async () => {
    const c = await mkCandidate({ summary: '<script>alert(1)</script> & proud' });
    for (const layout of ['classic', 'modern', 'compact']) {
      const r = await request(app).get(`${API}/me/candidate-profile/cv.html`).query({ layout }).set(auth(c.accessToken));
      expect(r.status, layout).toBe(200);
      expect(r.headers['content-type']).toContain('text/html');
      expect(String(r.headers['cache-control'])).toContain('no-store');
      expect(r.text).not.toContain('<script>');
      expect(r.text).toContain('&lt;script&gt;');
      expect(r.text).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
      expect(r.text).toContain('dir="ltr"');
    }
    expect((await request(app).get(`${API}/me/candidate-profile/cv.html`).query({ layout: 'fancy' }).set(auth(c.accessToken))).status).toBe(400);
    expect((await request(app).get(`${API}/me/candidate-profile/cv.html`).query({ layout: 'classic' })).status).toBe(401);
    await db.user.update({ where: { id: c.user.id }, data: { language: 'AR' } });
    invalidateUserSessions(c.user.id);
    const ar = await request(app).get(`${API}/me/candidate-profile/cv.html`).query({ layout: 'modern' }).set(auth(c.accessToken));
    expect(ar.text).toContain('dir="rtl"');
  });
});

describe('Jobs: applying', () => {
  const quick = { fullName: 'Omar Ali', phone: '+249911111111', email: 'omar@example.com', city: 'Khartoum' };
  it('QUICK apply: required fields, duplicates, own job, unavailable job, anonymous, unverified, daily limit', async () => {
    const e = await mkEmployer(); const c = await mkUser();
    const j = await mkJob(e.accessToken);
    const apply = (token: string | null, id: string, b: Record<string, unknown>) => { const q = request(app).post(`${API}/jobs/${id}/apply`); if (token) q.set(auth(token)); return q.send(b); };
    expect((await apply(c.accessToken, j.id, { tier: 'QUICK', quick: { fullName: 'x' } })).status).toBe(400);
    expect((await apply(c.accessToken, j.id, { tier: 'QUICK' })).status).toBe(400);
    const ok = await apply(c.accessToken, j.id, { tier: 'QUICK', quick, answers: { q1: 'yes' } });
    expect(OK, JSON.stringify(ok.body)).toContain(ok.status);
    expect(ok.body.status).toBe('SUBMITTED');
    await waitNotif(e.user.id, 'job_application');
    const dup = await apply(c.accessToken, j.id, { tier: 'QUICK', quick });
    expect([dup.status, dup.body.error.code]).toEqual([409, 'ALREADY_APPLIED']);
    expect((await apply(e.accessToken, j.id, { tier: 'QUICK', quick })).status).toBe(422);
    expect((await apply(null, j.id, { tier: 'QUICK', quick })).status).toBe(401);
    const unv = await mkUser({ verified: false });
    expect((await apply(unv.accessToken, j.id, { tier: 'QUICK', quick })).status).toBe(403);
    const car = await mkListing(e.accessToken, { title: 'A car not a job here' });
    expect((await apply(c.accessToken, car.id, { tier: 'QUICK', quick })).status).toBe(404);
    const expired = await mkJob(e.accessToken, { title: 'Expired job zz' });
    await db.listing.update({ where: { id: expired.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await apply(c.accessToken, expired.id, { tier: 'QUICK', quick })).status).toBe(404);
    await setS('limits.applicationsPerDay', 2);
    const j2 = await mkJob(e.accessToken, { title: 'Second job zz' }); const j3 = await mkJob(e.accessToken, { title: 'Third job zz' });
    expect(OK).toContain((await apply(c.accessToken, j2.id, { tier: 'QUICK', quick })).status);
    const over = await apply(c.accessToken, j3.id, { tier: 'QUICK', quick });
    expect([over.status, over.body.error.code]).toEqual([429, 'APPLICATION_LIMIT']);
  });

  it('FULL apply needs a complete profile, snapshots it (frozen), and only shares own documents', async () => {
    const e = await mkEmployer(); const j = await mkJob(e.accessToken);
    const empty = await mkUser();
    expect((await request(app).post(`${API}/jobs/${j.id}/apply`).set(auth(empty.accessToken)).send({ tier: 'FULL' })).status).toBe(400);
    await request(app).put(`${API}/me/candidate-profile`).set(auth(empty.accessToken)).send(candBody({ education: [], experience: [] }));
    expect((await request(app).post(`${API}/jobs/${j.id}/apply`).set(auth(empty.accessToken)).send({ tier: 'FULL' })).status).toBe(400);

    const c = await mkCandidate();
    const cv = await privateDoc(c.accessToken); await addDoc(c.accessToken, cv, 'CV');
    const foreign = await privateDoc((await mkUser()).accessToken);
    const badDoc = await request(app).post(`${API}/jobs/${j.id}/apply`).set(auth(c.accessToken)).send({ tier: 'FULL', documentMediaIds: [foreign] });
    expect(badDoc.status, 'foreign documents must be rejected, not silently dropped').toBe(400);
    const ok = await request(app).post(`${API}/jobs/${j.id}/apply`).set(auth(c.accessToken)).send({ tier: 'FULL', documentMediaIds: [cv] });
    expect(OK, JSON.stringify(ok.body)).toContain(ok.status);
    await request(app).put(`${API}/me/candidate-profile`).set(auth(c.accessToken)).send(candBody({ summary: 'CHANGED AFTER APPLYING' }));
    const row = (await db.jobApplication.findUnique({ where: { id: ok.body.id } }))!;
    expect(JSON.stringify(row.snapshot)).not.toContain('CHANGED AFTER APPLYING');
    expect(JSON.stringify(row.snapshot)).toContain('Experienced driver');
    expect(row.documentMediaIds).toEqual([cv]);
  });
});

describe('Jobs: employer dashboard, documents, withdraw', () => {
  async function applied() {
    const e = await mkEmployer(); const c = await mkCandidate(); const stranger = await mkEmployer();
    const j = await mkJob(e.accessToken);
    const cv = await privateDoc(c.accessToken); await addDoc(c.accessToken, cv, 'CV');
    const a = await request(app).post(`${API}/jobs/${j.id}/apply`).set(auth(c.accessToken)).send({ tier: 'FULL', documentMediaIds: [cv] });
    return { e, c, stranger, j, cv, id: a.body.id as string };
  }
  it('list shows opaque document refs only; opening marks VIEWED once and notifies the candidate once', async () => {
    const { e, c, stranger, j, cv, id } = await applied();
    const list = await request(app).get(`${API}/jobs/${j.id}/applications`).set(auth(e.accessToken));
    expect(list.status).toBe(200);
    const apps = listOf(list.body);
    expect(apps).toHaveLength(1);
    expect(apps[0].documents).toHaveLength(1);
    expect(apps[0].documents[0].ref).toMatch(/^[0-9a-f]{12}$/);
    expect(JSON.stringify(list.body), 'raw media id leaked').not.toContain(cv);
    expect(JSON.stringify(list.body), 'part of the media id leaked').not.toContain(cv.slice(0, 8));
    expect(apps[0].snapshot.fullName).toBeTruthy();
    expect([403, 404]).toContain((await request(app).get(`${API}/jobs/${j.id}/applications`).set(auth(stranger.accessToken))).status);
    expect((await request(app).get(`${API}/jobs/${j.id}/applications`).set(auth(c.accessToken))).status).toBeGreaterThanOrEqual(403);
    expect((await db.jobApplication.findUnique({ where: { id } }))!.status).toBe('SUBMITTED');
    const open = await request(app).get(`${API}/applications/${id}`).set(auth(e.accessToken));
    expect(open.status).toBe(200);
    expect(open.body.status).toBe('VIEWED');
    await request(app).get(`${API}/applications/${id}`).set(auth(e.accessToken));
    await settle(400);
    expect(await notifCount(c.user.id, 'application_viewed')).toBe(1);
    expect((await request(app).get(`${API}/applications/${id}`).set(auth(stranger.accessToken))).status).toBe(404);
    const mine = await request(app).get(`${API}/applications/${id}`).set(auth(c.accessToken));
    expect(mine.status).toBe(200);
    expect(mine.body.employerNotes).toBeUndefined();
  });

  it('status flow follows the transition table and notifies the candidate', async () => {
    const { e, c, id } = await applied();
    const patch = (status: string, notes?: string) => request(app).patch(`${API}/applications/${id}`).set(auth(e.accessToken)).send({ status, notes });
    await request(app).get(`${API}/applications/${id}`).set(auth(e.accessToken));
    const bad = await patch('HIRED');
    expect([bad.status, bad.body.error.code]).toEqual([409, 'INVALID_TRANSITION']);
    expect((await patch('SHORTLISTED', 'Strong profile')).body.status).toBe('SHORTLISTED');
    await waitNotif(c.user.id, 'application_status');
    expect((await patch('INTERVIEW')).status).toBe(200);
    expect((await patch('HIRED')).status).toBe(200);
    expect((await patch('REJECTED')).status).toBe(409);
    expect((await db.jobApplication.findUnique({ where: { id } }))!.employerNotes).toBe('Strong profile');
    expect((await request(app).patch(`${API}/applications/${id}`).set(auth(c.accessToken)).send({ status: 'REJECTED' })).status).toBeGreaterThanOrEqual(403);
  });

  it('document access: only the job owner, only listed refs, ≤5-minute signed URL; withdrawn applications lock', async () => {
    const { e, c, stranger, id, cv } = await applied();
    const list = await request(app).get(`${API}/jobs/${(await db.jobApplication.findUnique({ where: { id } }))!.listingId}/applications`).set(auth(e.accessToken));
    const ref = listOf(list.body)[0].documents[0].ref;
    const doc = await request(app).get(`${API}/applications/${id}/documents/${ref}`).set(auth(e.accessToken));
    expect(doc.status, JSON.stringify(doc.body)).toBe(200);
    expect(doc.body.expiresInSec).toBeLessThanOrEqual(300);
    expect(doc.body.expiresInSec).toBeGreaterThan(0);
    const file = await request(app).get(new URL(doc.body.url, 'http://localhost').pathname).buffer(true).parse((res: any, cb: any) => { const ch: Buffer[] = []; res.on('data', (d: Buffer) => ch.push(d)); res.on('end', () => cb(null, Buffer.concat(ch))); });
    expect(file.status).toBe(200);
    expect((file.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');
    expect((await request(app).get(`${API}/applications/${id}/documents/${ref}`).set(auth(stranger.accessToken))).status).toBe(404);
    expect((await request(app).get(`${API}/applications/${id}/documents/${ref}`).set(auth(c.accessToken))).status).toBe(404);
    expect((await request(app).get(`${API}/applications/${id}/documents/000000000000`).set(auth(e.accessToken))).status).toBe(404);
    expect((await request(app).get(`${API}/applications/${id}/documents/${cv}`).set(auth(e.accessToken))).status, 'raw media ids must not work as refs').toBe(404);
    const ev = await db.analyticsEvent.findFirst({ where: { type: 'document_access' } });
    expect(ev).toBeTruthy();
    expect(JSON.stringify(ev)).not.toContain('Khartoum Technical');
    expect((await request(app).post(`${API}/applications/${id}/withdraw`).set(auth(c.accessToken))).status).toBeLessThan(300);
    await waitNotif(e.user.id, 'application_withdrawn');
    expect((await request(app).get(`${API}/applications/${id}/documents/${ref}`).set(auth(e.accessToken))).status).toBe(404);
  });

  it('withdraw: candidate only, not after a final decision; /me/applications lists mine', async () => {
    const { e, c, id } = await applied();
    expect((await request(app).post(`${API}/applications/${id}/withdraw`).set(auth(e.accessToken))).status).toBe(404);
    const mine = await request(app).get(`${API}/me/applications`).set(auth(c.accessToken));
    expect(listOf(mine.body).map((x) => x.id)).toEqual([id]);
    expect(listOf(mine.body)[0].job.title).toBeTruthy();
    await db.jobApplication.update({ where: { id }, data: { status: 'HIRED' } });
    expect((await request(app).post(`${API}/applications/${id}/withdraw`).set(auth(c.accessToken))).status).toBe(409);
  });
});

describe('Jobs: CV build requests', () => {
  it('one open request at a time; approve / revision only when DELIVERED; owner only', async () => {
    const c = await mkUser(); const other = await mkUser();
    const create = () => request(app).post(`${API}/cv-requests`).set(auth(c.accessToken)).send({ payload: { fullName: 'Omar', experience: [{ company: 'ABC', title: 'Driver' }], notes: 'Modern style' } });
    const r = await create();
    expect(OK, JSON.stringify(r.body)).toContain(r.status);
    const id = r.body.id as string;
    const dup = await create();
    expect([dup.status, dup.body.error.code]).toEqual([409, 'CV_REQUEST_OPEN']);
    expect(listOf((await request(app).get(`${API}/me/cv-requests`).set(auth(c.accessToken))).body)).toHaveLength(1);
    expect((await request(app).post(`${API}/cv-requests/${id}/approve`).set(auth(c.accessToken))).status).toBe(409);
    expect((await request(app).post(`${API}/cv-requests/${id}/revision`).set(auth(c.accessToken)).send({ note: 'x' })).status).toBe(409);
    await db.cvBuildRequest.update({ where: { id }, data: { status: 'DELIVERED' } });
    expect((await request(app).post(`${API}/cv-requests/${id}/approve`).set(auth(other.accessToken))).status).toBe(404);
    expect((await request(app).post(`${API}/cv-requests/${id}/revision`).set(auth(c.accessToken)).send({})).status).toBe(400);
    expect((await request(app).post(`${API}/cv-requests/${id}/revision`).set(auth(c.accessToken)).send({ note: 'Please use a darker theme' })).status).toBeLessThan(300);
    expect((await db.cvBuildRequest.findUnique({ where: { id } }))!.status).toBe('REVISION_REQUESTED');
    await db.cvBuildRequest.update({ where: { id }, data: { status: 'DELIVERED' } });
    expect((await request(app).post(`${API}/cv-requests/${id}/approve`).set(auth(c.accessToken))).status).toBeLessThan(300);
    expect((await db.cvBuildRequest.findUnique({ where: { id } }))!.status).toBe('APPROVED');
    expect(OK).toContain((await create()).status);     // allowed again once the previous one is closed
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// BUSINESS
// ═════════════════════════════════════════════════════════════════════════════
async function mkBusiness(owner: any, over: Record<string, unknown> = {}) {
  const r = await request(app).post(`${API}/business`).set(auth(owner.accessToken)).send({ type: 'DEALER', name: 'Acme Motors', description: 'Cars', hours: { mon: [['09:00', '17:00']] }, cityId: C.city.id, contacts: { whatsapp: PHONE }, ...over });
  expect(OK, JSON.stringify(r.body)).toContain(r.status);
  return r.body;
}
async function addStaff(biz: any, owner: any, role: string) {
  const s = await mkUser();
  const inv = await request(app).post(`${API}/business/${biz.id}/staff/invite`).set(auth(owner.accessToken)).send({ email: s.email, role });
  expect(OK, JSON.stringify(inv.body)).toContain(inv.status);
  const tok = (await request(app).get('/dev/last-otp').query({ email: s.email, purpose: 'BUSINESS_INVITE' })).body.code;
  expect(tok).toBeTruthy();
  const acc = await request(app).post(`${API}/business/staff/accept`).set(auth(s.accessToken)).send({ token: tok });
  expect(OK, JSON.stringify(acc.body)).toContain(acc.status);
  return s;
}
const bizListing = (token: string, businessId: string, over: Record<string, unknown> = {}) =>
  request(app).post(`${API}/listings`).set(auth(token)).send(baseListing({ businessId, ...over }));

describe('Business: profile', () => {
  it('creates once, unique slug, grants DEALER, public read by id and slug; verified users only', async () => {
    const o1 = await mkUser(); const o2 = await mkUser(); const o3 = await mkUser();
    const b1 = await mkBusiness(o1);
    expect(b1.slug).toBe('acme-motors');
    expect((await db.user.findUnique({ where: { id: o1.user.id } }))!.capabilities).toContain('DEALER');
    expect(await businessRole(o1.user.id, b1.id)).toBe('OWNER');
    const dup = await request(app).post(`${API}/business`).set(auth(o1.accessToken)).send({ type: 'DEALER', name: 'Another' });
    expect([dup.status, dup.body.error.code]).toEqual([409, 'BUSINESS_EXISTS']);
    const b2 = await mkBusiness(o2);
    expect(b2.slug).not.toBe(b1.slug);
    expect(b2.slug).toMatch(/^acme-motors-\d+$/);
    const ar = await mkBusiness(o3, { name: 'معرض النيل للسيارات' });
    expect(ar.slug).toMatch(/^[a-z0-9-]+$/);
    const byId = await request(app).get(`${API}/business/${b1.id}`); const bySlug = await request(app).get(`${API}/business/${b1.slug}`);
    expect(byId.status).toBe(200); expect(bySlug.body.id).toBe(b1.id);
    expect(byId.body).toMatchObject({ name: 'Acme Motors', activeListings: 0 });
    expect(JSON.stringify(byId.body)).not.toContain('passwordHash');
    expect((await request(app).get(`${API}/business/does-not-exist`)).status).toBe(404);
    const unv = await mkUser({ verified: false });
    expect((await request(app).post(`${API}/business`).set(auth(unv.accessToken)).send({ type: 'DEALER', name: 'X' })).status).toBe(403);
  });

  it('only OWNER/MANAGER may edit; others get 404', async () => {
    const o = await mkUser(); const stranger = await mkUser();
    const b = await mkBusiness(o);
    const mgr = await addStaff(b, o, 'MANAGER'); const ed = await addStaff(b, o, 'EDITOR');
    const patch = (t: string) => request(app).patch(`${API}/business/${b.id}`).set(auth(t)).send({ description: 'New description' });
    expect((await patch(o.accessToken)).status).toBe(200);
    expect((await patch(mgr.accessToken)).status).toBe(200);
    expect((await patch(ed.accessToken)).status).toBe(404);
    expect((await patch(stranger.accessToken)).status).toBe(404);
    expect((await request(app).patch(`${API}/business/${b.id}`).send({ description: 'x' })).status).toBe(401);
  });

  it('verification of kind BUSINESS requires a business', async () => {
    const u = await mkUser();
    const doc = await privateDoc(u.accessToken);
    const r = await request(app).post(`${API}/me/verification`).set(auth(u.accessToken)).send({ kind: 'BUSINESS', documentMediaIds: [doc] });
    expect([r.status, r.body.error?.code]).toEqual([422, 'BUSINESS_REQUIRED']);
    await mkBusiness(u);
    expect(OK).toContain((await request(app).post(`${API}/me/verification`).set(auth(u.accessToken)).send({ kind: 'BUSINESS', documentMediaIds: [doc] })).status);
  });
});

describe('Business: staff', () => {
  it('invite → accept (email must match, single use, expiry) → roles', async () => {
    const o = await mkUser(); const b = await mkBusiness(o); const invitee = await mkUser(); const wrongUser = await mkUser();
    const inv = (t: string, email: string, role = 'EDITOR') => request(app).post(`${API}/business/${b.id}/staff/invite`).set(auth(t)).send({ email, role });
    expect((await inv(wrongUser.accessToken, invitee.email)).status).toBe(404);
    expect((await inv(o.accessToken, invitee.email, 'OWNER')).status).toBe(400);
    expect((await inv(o.accessToken, invitee.email)).status).toBe(200);
    const token = (await request(app).get('/dev/last-otp').query({ email: invitee.email, purpose: 'BUSINESS_INVITE' })).body.code;
    const hash = (await db.businessStaff.findFirst({ where: { businessId: b.id, email: invitee.email } }))!.inviteTokenHash;
    expect(hash).toBeTruthy();
    expect(hash).not.toBe(token);
    const wrong = await request(app).post(`${API}/business/staff/accept`).set(auth(wrongUser.accessToken)).send({ token });
    expect(wrong.status).toBe(403);
    const unk = await request(app).post(`${API}/business/staff/accept`).set(auth(invitee.accessToken)).send({ token: 'f'.repeat(64) });
    expect([unk.status, unk.body.error.code]).toEqual([400, 'INVALID_INVITE']);
    expect((await request(app).post(`${API}/business/staff/accept`).send({ token })).status).toBe(401);
    expect((await request(app).post(`${API}/business/staff/accept`).set(auth(invitee.accessToken)).send({ token })).status).toBe(200);
    expect(await businessRole(invitee.user.id, b.id)).toBe('EDITOR');
    const again = await request(app).post(`${API}/business/staff/accept`).set(auth(invitee.accessToken)).send({ token });
    expect([again.status, again.body.error.code]).toEqual([400, 'INVALID_INVITE']);

    const late = await mkUser();
    await inv(o.accessToken, late.email, 'SUPPORT');
    const lateTok = (await request(app).get('/dev/last-otp').query({ email: late.email, purpose: 'BUSINESS_INVITE' })).body.code;
    await db.businessStaff.updateMany({ where: { businessId: b.id, email: late.email }, data: { inviteExpiresAt: new Date(Date.now() - 1000) } });
    const exp = await request(app).post(`${API}/business/staff/accept`).set(auth(late.accessToken)).send({ token: lateTok });
    expect([exp.status, exp.body.error.code]).toEqual([400, 'INVALID_INVITE']);
  });

  it('inviting the owner (or an existing member) never demotes or un-accepts them', async () => {
    const o = await mkUser(); const b = await mkBusiness(o); const m = await addStaff(b, o, 'MANAGER');
    const r = await request(app).post(`${API}/business/${b.id}/staff/invite`).set(auth(o.accessToken)).send({ email: o.email.toUpperCase(), role: 'SUPPORT' });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await businessRole(o.user.id, b.id)).toBe('OWNER');
    const again = await request(app).post(`${API}/business/${b.id}/staff/invite`).set(auth(o.accessToken)).send({ email: m.email.toUpperCase(), role: 'SUPPORT' });
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(await businessRole(m.user.id, b.id)).toBe('MANAGER');
    expect(await db.businessStaff.count({ where: { businessId: b.id } })).toBe(2);
  });

  it('list (OWNER/MANAGER), change role and remove (OWNER only; the OWNER row is immutable)', async () => {
    const o = await mkUser(); const b = await mkBusiness(o); const mgr = await addStaff(b, o, 'MANAGER'); const sup = await addStaff(b, o, 'SUPPORT');
    expect(listOf((await request(app).get(`${API}/business/${b.id}/staff`).set(auth(mgr.accessToken))).body)).toHaveLength(3);
    expect((await request(app).get(`${API}/business/${b.id}/staff`).set(auth(sup.accessToken))).status).toBe(404);
    const rows = await db.businessStaff.findMany({ where: { businessId: b.id } });
    const supRow = rows.find((r) => r.userId === sup.user.id)!; const ownerRow = rows.find((r) => r.role === 'OWNER')!;
    expect((await request(app).patch(`${API}/business/${b.id}/staff/${supRow.id}`).set(auth(mgr.accessToken)).send({ role: 'EDITOR' })).status).toBe(404);
    expect((await request(app).patch(`${API}/business/${b.id}/staff/${supRow.id}`).set(auth(o.accessToken)).send({ role: 'EDITOR' })).status).toBe(200);
    expect(await businessRole(sup.user.id, b.id)).toBe('EDITOR');
    expect((await request(app).patch(`${API}/business/${b.id}/staff/${ownerRow.id}`).set(auth(o.accessToken)).send({ role: 'MANAGER' })).status).toBeGreaterThanOrEqual(400);
    expect((await request(app).delete(`${API}/business/${b.id}/staff/${ownerRow.id}`).set(auth(o.accessToken))).status).toBeGreaterThanOrEqual(400);
    expect((await request(app).delete(`${API}/business/${b.id}/staff/${supRow.id}`).set(auth(o.accessToken))).status).toBeLessThan(300);
    expect(await businessRole(sup.user.id, b.id)).toBeNull();
    const roleBadEnum = await request(app).patch(`${API}/business/${b.id}/staff/${supRow.id}`).set(auth(o.accessToken)).send({ role: 'GOD' });
    expect([400, 404]).toContain(roleBadEnum.status);
  });
});

describe('Business: listings, bulk, inbox integration', () => {
  it('members create business listings by role; strangers and SUPPORT cannot; listing counts and public list work', async () => {
    const o = await mkUser(); const b = await mkBusiness(o); const ed = await addStaff(b, o, 'EDITOR'); const sup = await addStaff(b, o, 'SUPPORT'); const stranger = await mkUser();
    const mine = await bizListing(ed.accessToken, b.id, { title: 'Dealer stock by editor' });
    expect(OK, JSON.stringify(mine.body)).toContain(mine.status);
    expect((await db.listing.findUnique({ where: { id: unwrap(mine.body).id } }))!.businessId).toBe(b.id);
    expect([403, 404]).toContain((await bizListing(stranger.accessToken, b.id)).status);
    expect([403, 404]).toContain((await bizListing(sup.accessToken, b.id)).status);
    expect((await request(app).get(`${API}/business/${b.id}`)).body.activeListings).toBe(1);
    const pub = await request(app).get(`${API}/business/${b.id}/listings`);
    expect(pub.status).toBe(200);
    expect((pub.body.items ?? listOf(pub.body)).map((x: any) => x.id)).toEqual([unwrap(mine.body).id]);
    await setS('limits.activeListingsBusiness', 1);
    const over = await bizListing(o.accessToken, b.id, { title: 'Second stock over the business cap' });
    expect([over.status, over.body.error.code]).toEqual([422, 'LISTING_CAP_REACHED']);
  });

  it('editors manage business listings (patch, sold, renew, archive, bulk); support and strangers cannot', async () => {
    const o = await mkUser(); const b = await mkBusiness(o); const ed = await addStaff(b, o, 'EDITOR'); const sup = await addStaff(b, o, 'SUPPORT'); const stranger = await mkUser();
    const l = unwrap((await bizListing(o.accessToken, b.id, { title: 'Owner posted business stock' })).body);
    const l2 = unwrap((await bizListing(o.accessToken, b.id, { title: 'Second owner posted stock' })).body);
    expect((await request(app).patch(`${API}/listings/${l.id}`).set(auth(ed.accessToken)).send({ price: 4400 })).status).toBe(200);
    expect(Number((await db.listing.findUnique({ where: { id: l.id } }))!.price)).toBe(4400);
    expect([403, 404]).toContain((await request(app).patch(`${API}/listings/${l.id}`).set(auth(sup.accessToken)).send({ price: 1 })).status);
    expect([403, 404]).toContain((await request(app).patch(`${API}/listings/${l.id}`).set(auth(stranger.accessToken)).send({ price: 1 })).status);
    const bulk = await request(app).post(`${API}/listings/bulk`).set(auth(ed.accessToken)).send({ action: 'SOLD', ids: [l.id, l2.id] });
    expect(bulk.status, JSON.stringify(bulk.body)).toBe(200);
    expect((await db.listing.findUnique({ where: { id: l.id } }))!.status).toBe('SOLD');
    expect((await db.listing.findUnique({ where: { id: l2.id } }))!.status).toBe('SOLD');
    const l3 = unwrap((await bizListing(o.accessToken, b.id, { title: 'Third owner posted stock' })).body);
    expect([403, 404]).toContain((await request(app).post(`${API}/listings/${l3.id}/sold`).set(auth(stranger.accessToken))).status);
    expect(OK).toContain((await request(app).post(`${API}/listings/${l3.id}/archive`).set(auth(ed.accessToken))).status);
  });

  it('shared inbox: threads carry businessId; SUPPORT+ read and reply as the business; staff identity stays hidden', async () => {
    const o = await mkUser(); const b = await mkBusiness(o); const sup = await addStaff(b, o, 'SUPPORT'); const stranger = await mkUser(); const buyer = await mkUser();
    const l = unwrap((await bizListing(o.accessToken, b.id, { title: 'Inbox business stock listing' })).body);
    const t = await request(app).post(`${API}/threads`).set(auth(buyer.accessToken)).send({ listingId: l.id, message: 'Is it available?' });
    expect(OK, JSON.stringify(t.body)).toContain(t.status);
    const threadId = (t.body.thread ?? t.body).id as string;
    expect((await db.chatThread.findUnique({ where: { id: threadId } }))!.businessId).toBe(b.id);
    const inbox = await request(app).get(`${API}/business/${b.id}/threads`).set(auth(sup.accessToken));
    expect(inbox.status).toBe(200);
    expect(listOf(inbox.body).map((x) => x.id)).toEqual([threadId]);
    expect((await request(app).get(`${API}/business/${b.id}/threads`).set(auth(stranger.accessToken))).status).toBe(404);
    const reply = await request(app).post(`${API}/business/${b.id}/threads/${threadId}/messages`).set(auth(sup.accessToken)).send({ body: 'Yes, come by today', idempotencyKey: 'biz-k1' });
    expect(OK, JSON.stringify(reply.body)).toContain(reply.status);
    const stored = (await db.chatMessage.findFirst({ where: { threadId, body: 'Yes, come by today' } }))!;
    expect(stored.senderId).toBe(o.user.id);
    expect(stored.handledByStaffId).toBe(sup.user.id);
    const again = await request(app).post(`${API}/business/${b.id}/threads/${threadId}/messages`).set(auth(sup.accessToken)).send({ body: 'Yes, come by today', idempotencyKey: 'biz-k1' });
    expect(OK).toContain(again.status);
    expect(await db.chatMessage.count({ where: { threadId, body: 'Yes, come by today' } })).toBe(1);
    const seen = await request(app).get(`${API}/threads/${threadId}/messages`).set(auth(buyer.accessToken));
    expect(JSON.stringify(seen.body)).toContain('Yes, come by today');
    expect(JSON.stringify(seen.body)).not.toContain(sup.user.id);
    await waitNotif(buyer.user.id, 'new_message');
    expect((await request(app).post(`${API}/business/${b.id}/threads/${threadId}/messages`).set(auth(stranger.accessToken)).send({ body: 'intruder' })).status).toBe(404);
  });
});

describe('Business: analytics', () => {
  async function setup() {
    const o = await mkUser(); const b = await mkBusiness(o); const mgr = await addStaff(b, o, 'MANAGER'); const ed = await addStaff(b, o, 'EDITOR');
    const l1 = unwrap((await bizListing(o.accessToken, b.id, { title: '=HYPERLINK("http://x","click") stock one' })).body);
    const l2 = unwrap((await bizListing(o.accessToken, b.id, { title: 'Analytics stock two listing' })).body);
    return { o, b, mgr, ed, l1, l2 };
  }
  it('computes views, unique views, leads, conversion, impressions and top listings; access is MANAGER+ only', async () => {
    const { o, b, mgr, ed, l1, l2 } = await setup();
    for (const d of ['d1', 'd2', 'd3']) await request(app).get(`${API}/listings/${l1.id}`).set('X-Device-Id', `an-${d}`);
    await request(app).get(`${API}/listings/${l2.id}`).set('X-Device-Id', 'an-d1');
    for (const type of ['CHAT', 'WHATSAPP', 'CALL']) await request(app).post(`${API}/listings/${l1.id}/lead`).set('X-Device-Id', `lead-${type}`).send({ type });
    await request(app).get(`${API}/search`).query({ q: 'Analytics stock' });
    await waitFor(async () => (await db.analyticsEvent.count({ where: { type: 'search_impression', listingId: l2.id } })) > 0, 3000);
    const a = await waitFor(async () => { const r = await request(app).get(`${API}/business/${b.id}/analytics`).set(auth(o.accessToken)); return r.body.views >= 4 ? r : null; }, 4000);
    expect(a.status).toBe(200);
    expect(a.body.views).toBeGreaterThanOrEqual(4);
    expect(a.body.uniqueViews).toBeGreaterThanOrEqual(4);
    expect(a.body.leads).toEqual({ chat: 1, whatsapp: 1, call: 1, total: 3 });
    expect(a.body.conversion).toBeCloseTo(3 / a.body.uniqueViews, 4);
    expect(a.body.searchImpressions).toBeGreaterThanOrEqual(1);
    expect(a.body.topListings[0].id).toBe(l1.id);
    expect(a.body.topListings[0].leads).toBe(3);
    expect(a.body.topListings.length).toBeLessThanOrEqual(10);
    noContactData(a.body);
    expect((await request(app).get(`${API}/business/${b.id}/analytics`).set(auth(mgr.accessToken))).status).toBe(200);
    expect((await request(app).get(`${API}/business/${b.id}/analytics`).set(auth(ed.accessToken))).status).toBe(404);
    expect((await request(app).get(`${API}/business/${b.id}/analytics`).set(auth((await mkUser()).accessToken))).status).toBe(404);
    expect((await request(app).get(`${API}/business/${b.id}/analytics`)).status).toBe(401);
    const empty = await request(app).get(`${API}/business/${b.id}/analytics`).query({ from: ymd(inDays(10)), to: ymd(inDays(12)) }).set(auth(o.accessToken));
    expect(empty.body.views).toBe(0);
    expect(empty.body.conversion).toBe(0);
    expect((await request(app).get(`${API}/business/${b.id}/analytics`).query({ from: ymd(inDays(-200)), to: ymd(inDays(0)) }).set(auth(o.accessToken))).status).toBe(400);
  });

  it('audience cities are aggregated and buckets below analytics.minBucket are omitted', async () => {
    const { o, b, l1 } = await setup();
    const big = await db.place.create({ data: { level: 'CITY', nameEn: 'Bigtown', nameAr: 'كبيرة' } as never });
    const small = await db.place.create({ data: { level: 'CITY', nameEn: 'Smalltown', nameAr: 'صغيرة' } as never });
    await db.analyticsEvent.createMany({ data: [...Array(5)].map(() => ({ type: 'listing_view', listingId: l1.id, cityId: big.id })) as never });
    await db.analyticsEvent.createMany({ data: [...Array(4)].map(() => ({ type: 'listing_view', listingId: l1.id, cityId: small.id })) as never });
    const a = await request(app).get(`${API}/business/${b.id}/analytics`).set(auth(o.accessToken));
    const cities = a.body.audienceCities as any[];
    expect(cities.map((c) => c.cityId)).toContain(big.id);
    expect(cities.map((c) => c.cityId)).not.toContain(small.id);
    expect(cities.find((c) => c.cityId === big.id).count).toBe(5);
  });

  it('CSV export: text/csv, header row, CSV-injection protection', async () => {
    const { o, b, mgr, ed, l1 } = await setup();
    await request(app).post(`${API}/listings/${l1.id}/lead`).set('X-Device-Id', 'csv-lead').send({ type: 'CHAT' });
    await settle(300);
    const r = await request(app).get(`${API}/business/${b.id}/analytics.csv`).set(auth(o.accessToken));
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('text/csv');
    expect(r.text.split('\n')[0]).toBe('metric,value');
    expect(r.text).toContain('conversion,');
    const line = r.text.split('\n').find((x) => x.includes('HYPERLINK'));
    if (line) expect(line.startsWith('"\'=') || line.includes(',"\'=') || line.includes('"\'=HYPERLINK')).toBe(true);
    expect((await request(app).get(`${API}/business/${b.id}/analytics.csv`).set(auth(mgr.accessToken))).status).toBe(200);
    expect((await request(app).get(`${API}/business/${b.id}/analytics.csv`).set(auth(ed.accessToken))).status).toBe(404);
    expect((await request(app).get(`${API}/business/${b.id}/analytics.csv`)).status).toBe(401);
  });
});
