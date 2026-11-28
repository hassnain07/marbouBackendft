/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SLICE 3 TESTS — Search, Favorites, Saved searches, Chat (REST + sockets), Offers, Notifications
 * (put this file at: test/slice3.test.ts)
 *
 * Written against the Slice 3 contract. If a test fails, decide whether the CODE or the CONTRACT is wrong;
 * never weaken an assertion just to get green. The privacy tests (no phone / no exact coordinates /
 * no internal fields in thread payloads) must never be relaxed.
 *
 * Isolation: the catalog (Category / CategoryAttribute / Place) is created once in beforeAll;
 * users, listings, chat, notifications and settings are reset before every test.
 *
 * Mocks: push and email delivery are mocked so tests can assert "push sent / not sent".
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import sharp from 'sharp';
import { io as ioc, type Socket } from 'socket.io-client';

vi.mock('../src/shared/push', () => ({ sendPush: vi.fn(async () => undefined) }));
vi.mock('../src/shared/email', async (importOriginal) => {
  const orig: any = await importOriginal();
  return { ...orig, sendEmail: vi.fn(async () => undefined) };
});

import {
  app, db, clearTables, seedSettings,
  createTestUser, createAndLoginUser,
} from './helpers';
import { settings } from '../src/shared/settings';
import { invalidateUserSessions } from '../src/shared/auth';
import { sendPush } from '../src/shared/push';
import { sendEmail } from '../src/shared/email';
import { notify } from '../src/shared/notify';
import { initSockets } from '../src/sockets/chat';
import { onListingActivated, onListingStatusChanged } from '../src/modules/listings/hooks';
import { runExpiryReminders, runResponseRateJob } from '../src/cron';

const API = '/api/v1';
const OK = [200, 201];
const PHONE = '+249912345678';
const PHONE_DIGITS = '912345678';

// ─── helpers ─────────────────────────────────────────────────────────────────
const rnd = () => `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms));
const unwrap = (b: any) => b?.listing ?? b;
const listOf = (b: any): any[] => (Array.isArray(b) ? b : (b?.data ?? b?.items ?? []));
const setS = (key: string, value: unknown) => settings.set(key, value, { type: 'SYSTEM', id: 'test' });

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 3000, step = 100): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await settle(step);
  }
}
const notifCount = (userId: string, type: string) => db.notification.count({ where: { userId, type } });
const waitNotif = (userId: string, type: string, ms = 3000) =>
  waitFor(async () => (await db.notification.findFirst({ where: { userId, type } })) ?? null, ms);

function collectKeys(v: unknown, out: Set<string>) {
  if (Array.isArray(v)) v.forEach((x) => collectKeys(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.add(k); collectKeys(x, out); }
}

// ─── catalog fixture ─────────────────────────────────────────────────────────
let C: { vehicles: any; cars: any; electronics: any; phones: any; city: any };
const mkCategory = (data: Record<string, unknown>) =>
  db.category.create({ data: { nameEn: 'Test', nameAr: 'اختبار', displayOrder: 0, isActive: true, ...data } as never });
const mkAttr = (categoryId: string, key: string, dataType: string, extra: Record<string, unknown> = {}) =>
  db.categoryAttribute.create({
    data: { categoryId, attributeKey: key, labelEn: key, labelAr: key, dataType, isRequired: false, displayOrder: 0, ...extra } as never,
  });

beforeAll(async () => {
  await clearTables();
  await db.$executeRawUnsafe(`TRUNCATE "CategoryAttribute","Category","Place" RESTART IDENTITY CASCADE`);
  C = {} as any;
  C.vehicles = await mkCategory({ slug: 't3-vehicles', nameEn: 'Vehicles', nameAr: 'مركبات', supportsCompare: true });
  C.cars = await mkCategory({ slug: 't3-cars', nameEn: 'Cars', nameAr: 'سيارات', parentId: C.vehicles.id });
  C.electronics = await mkCategory({ slug: 't3-electronics', nameEn: 'Electronics', nameAr: 'إلكترونيات', supportsCompare: false });
  C.phones = await mkCategory({ slug: 't3-phones', nameEn: 'Phones', nameAr: 'هواتف', parentId: C.electronics.id });
  const opt = (v: string) => ({ value: v, labelEn: v, labelAr: v });
  await mkAttr(C.cars.id, 'make', 'SINGLE_SELECT', { isRequired: true, isFilterable: true, showInCompare: true, optionsList: ['toyota', 'hyundai', 'kia'].map(opt) });
  await mkAttr(C.cars.id, 'year', 'NUMBER', { isRequired: true, isFilterable: true, showInCompare: true, validationRules: { min: 1980, max: 2030 } });
  await mkAttr(C.cars.id, 'mileage', 'NUMBER', { showInCompare: true, validationRules: { min: 0 } });
  await mkAttr(C.cars.id, 'dutyPaid', 'BOOLEAN', { isFilterable: true });
  await mkAttr(C.cars.id, 'features', 'MULTI_SELECT', { isFilterable: true, optionsList: ['sunroof', 'leather', 'camera'].map(opt) });
  await mkAttr(C.cars.id, 'color', 'TEXT', { isFilterable: false });
  C.city = await db.place.create({ data: { level: 'CITY', nameEn: 'Omdurman', nameAr: 'أم درمان' } as never });
});

beforeEach(async () => {
  vi.mocked(sendPush).mockClear();
  vi.mocked(sendEmail).mockClear();
  await clearTables();
  await db.$executeRawUnsafe(`TRUNCATE "SearchLog","Notification","Offer","ChatMessage","ChatThread","SavedSearch","Favorite" RESTART IDENTITY CASCADE`);
  settings.invalidate();
  await seedSettings();
  for (const [k, v] of Object.entries({
    'limits.activeListingsIndividual': 500, 'limits.listingsPerHour': 500, 'limits.listingsPerDay': 5000,
    'limits.messagesPerMinute': 1000, 'limits.messagesPerMinutePerRecipient': 1000,
  })) await setS(k, v);
});

// ─── sockets plumbing ────────────────────────────────────────────────────────
let server: http.Server;
let ioServer: any;
let baseUrl = '';
const openSockets: Socket[] = [];
beforeAll(async () => {
  server = http.createServer(app);
  ioServer = initSockets(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  ioServer?.close();
  await new Promise((r) => server.close(() => r(null)));
});
afterEach(() => { openSockets.splice(0).forEach((s) => s.disconnect()); });

function connect(token?: string): Promise<Socket> {
  const s = ioc(`${baseUrl}/chat`, { auth: token ? { token } : {}, transports: ['websocket'], forceNew: true, reconnection: false });
  openSockets.push(s);
  return new Promise((res, rej) => {
    s.on('connect', () => res(s));
    s.on('connect_error', (e) => rej(e));
  });
}
const waitEvent = (s: Socket, ev: string, ms = 2000) =>
  new Promise<any>((res, rej) => {
    const t = setTimeout(() => rej(new Error(`timeout waiting for socket event "${ev}"`)), ms);
    s.once(ev, (d: any) => { clearTimeout(t); res(d); });
  });
const joinThread = (s: Socket, threadId: string) => new Promise<any>((res) => s.emit('thread:join', threadId, res));
const noEvent = (s: Socket, ev: string, ms = 400) =>
  new Promise<boolean>((res) => { const h = () => res(false); s.once(ev, h); setTimeout(() => { s.off(ev, h); res(true); }, ms); });

// ─── builders ────────────────────────────────────────────────────────────────
async function mkUser(opts: { phone?: boolean; verified?: boolean } = {}) {
  if (opts.verified === false) {
    const { email, password } = await createTestUser({ email: `u_${rnd()}@test.com`, verified: false } as any);
    const login = await request(app).post(`${API}/auth/login`).send({ email, password, device: { id: 'd', name: 'd', os: 'test' } });
    return { user: login.body.user, accessToken: login.body.accessToken as string, email };
  }
  const u = await createAndLoginUser({ email: `u_${rnd()}@test.com` });
  if (opts.phone !== false) {
    await db.user.update({ where: { id: u.user.id }, data: { phone: PHONE } });
    invalidateUserSessions(u.user.id);
  }
  return u;
}
function body(over: Record<string, unknown> = {}) {
  const t = `Toyota Corolla ${rnd()}`;
  return {
    categoryId: C.cars.id, listingType: 'SALE', title: t,
    description: `Well maintained ${t}, single owner, full service history, ready to drive anywhere in Khartoum right now.`,
    price: 5000, currency: 'USD', isNegotiable: true, cityId: C.city.id,
    lat: 15.5, lng: 32.5, locationName: 'Omdurman', isApproxLocation: false,
    contactOptions: { call: true, whatsapp: true, chat: true },
    dynamicAttributes: { make: 'toyota', year: 2015 },
    isCustomOther: false, mediaIds: [] as string[], status: 'PUBLISH', ...over,
  };
}
async function mk(token: string, over: Record<string, unknown> = {}) {
  const r = await request(app).post(`${API}/listings`).set(auth(token)).send(body(over));
  expect(OK, `create failed: ${JSON.stringify(r.body)}`).toContain(r.status);
  return unwrap(r.body);
}
const search = (params: Record<string, unknown> = {}, token?: string) => {
  const r = request(app).get(`${API}/search`).query(params);
  return token ? r.set(auth(token)) : r;
};
const ids = (r: any) => (r.body.items ?? []).map((i: any) => i.id);
const openThread = async (buyerToken: string, listingId: string) => {
  const r = await request(app).post(`${API}/threads`).set(auth(buyerToken)).send({ listingId });
  expect(OK, JSON.stringify(r.body)).toContain(r.status);
  return (r.body.thread ?? r.body) as any;
};
const send = (token: string, threadId: string, b: Record<string, unknown>) =>
  request(app).post(`${API}/threads/${threadId}/messages`).set(auth(token)).send(b);
const msgs = async (token: string, threadId: string, q: Record<string, unknown> = {}) =>
  listOf((await request(app).get(`${API}/threads/${threadId}/messages`).query(q).set(auth(token))).body);
async function chatPair(listingOver: Record<string, unknown> = {}) {
  const seller = await mkUser(); const buyer = await mkUser();
  const listing = await mk(seller.accessToken, listingOver);
  const thread = await openThread(buyer.accessToken, listing.id);
  return { seller, buyer, listing, thread };
}
async function jpegUpload(token: string) {
  const buf = await sharp({ create: { width: 400, height: 300, channels: 3, background: { r: 10, g: 120, b: 200 } } }).jpeg().toBuffer();
  const r = await request(app).post(`${API}/media/images`).query({ purpose: 'listing' }).set(auth(token)).attach('file', buf, { filename: 'a.jpg', contentType: 'image/jpeg' });
  expect(OK, JSON.stringify(r.body)).toContain(r.status);
  return r.body;
}

// ═════════════════════════════════════════════════════════════════════════════
// SEARCH
// ═════════════════════════════════════════════════════════════════════════════
describe('Search: text, visibility, privacy', () => {
  it('finds matching listings, shape is {items,nextCursor,hasMore}, no phone / lat / lng in items', async () => {
    const s = await mkUser();
    const a = await mk(s.accessToken, { title: 'Toyota Corolla quicksearchtoken one', isApproxLocation: true, approxRadiusM: 500, lat: 15.123457, lng: 32.654321 });
    await mk(s.accessToken, { title: 'Hyundai Elantra different words entirely', dynamicAttributes: { make: 'hyundai', year: 2018 } });
    const r = await search({ q: 'quicksearchtoken' });
    expect(r.status).toBe(200);
    expect(ids(r)).toEqual([a.id]);
    expect(r.body).toHaveProperty('hasMore');
    expect(r.body).toHaveProperty('nextCursor');
    const item = r.body.items[0];
    expect(item.readableId).toMatch(/^MARBOU-\d{5,}$/);
    expect(item.seller.id).toBe(s.user.id);
    const keys = new Set<string>(); collectKeys(r.body, keys);
    for (const k of ['phone', 'verifiedPhone', 'email', 'lat', 'lng', 'ownershipDocKey', 'vehicleVin']) expect(keys.has(k), `forbidden key ${k}`).toBe(false);
    const txt = JSON.stringify(r.body);
    expect(txt).not.toContain(PHONE_DIGITS);
    expect(txt).not.toContain('15.123457');
    expect(txt).not.toContain('32.654321');
  });

  it('Arabic variants match (ة/ه, أ/ا)', async () => {
    const s = await mkUser();
    const l = await mk(s.accessToken, { title: 'سيارة تويوتا كورولا نظيفة جدا', description: 'سيارة ممتازة بحالة جيدة جدا للبيع في الخرطوم مع جميع الأوراق الرسمية جاهزة للتسليم الفوري.' });
    expect(ids(await search({ q: 'سياره' }))).toContain(l.id);
    expect(ids(await search({ q: 'سيارة' }))).toContain(l.id);
    const a = await mk(s.accessToken, { title: 'أحمد للسيارات معرض', description: 'معرض أحمد للسيارات المستعملة والجديدة في مدينة أم درمان بأسعار مناسبة للجميع دائما.' });
    expect(ids(await search({ q: 'احمد' }))).toContain(a.id);
  });

  it('only ACTIVE, undeleted, unexpired listings are returned', async () => {
    const s = await mkUser();
    const active = await mk(s.accessToken, { title: 'Visible zzvis listing alpha' });
    const hidden: string[] = [];
    for (const status of ['HIDDEN', 'AUTO_HIDDEN', 'SUSPENDED', 'PENDING_REVIEW', 'SOLD', 'EXPIRED', 'ARCHIVED', 'DRAFT']) {
      const l = await mk(s.accessToken, { title: `Not visible zzvis ${status} listing` });
      await db.listing.update({ where: { id: l.id }, data: { status } as never });
      hidden.push(l.id);
    }
    const del = await mk(s.accessToken, { title: 'Deleted zzvis listing here' });
    await db.listing.update({ where: { id: del.id }, data: { deletedAt: new Date() } });
    const past = await mk(s.accessToken, { title: 'Past expiry zzvis listing here' });
    await db.listing.update({ where: { id: past.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const got = ids(await search({ q: 'zzvis' }));
    expect(got).toEqual([active.id]);
    hidden.concat([del.id, past.id]).forEach((id) => expect(got).not.toContain(id));
  });

  it('validation: bad type, limit > 50, non-uuid category → 400', async () => {
    expect((await search({ type: 'NOPE' })).status).toBe(400);
    expect((await search({ limit: 51 })).status).toBe(400);
    expect((await search({ categoryId: 'abc' })).status).toBe(400);
    expect((await search({ sort: 'distance' })).status).toBe(400); // needs lat/lng
  });

  it('Cache-Control public only for anonymous requests WITHOUT geo', async () => {
    const u = await mkUser();
    const anon = await search({ q: 'x' });
    expect(String(anon.headers['cache-control'])).toContain('public');
    const geo = await search({ lat: 15.5, lng: 32.5, radiusKm: 5 });
    expect(String(geo.headers['cache-control'] ?? '')).not.toContain('public');
    const authed = await search({ q: 'x' }, u.accessToken);
    expect(String(authed.headers['cache-control'] ?? '')).not.toContain('public');
  });

  it('writes a SearchLog row (zero results flagged by resultCount 0)', async () => {
    await search({ q: 'qqqnothingmatchesthis' });
    const log = await waitFor(() => db.searchLog.findFirst({ where: { q: 'qqqnothingmatchesthis' } }));
    expect(log.resultCount).toBe(0);
    expect(JSON.stringify(log)).not.toContain('127.0.0.1');
  });
});

describe('Search: filters, sorting, pagination', () => {
  it('category subtree, city and type filters', async () => {
    const s = await mkUser();
    const car = await mk(s.accessToken, { title: 'Subtree zzsub car listing' });
    const ph = await mk(s.accessToken, { categoryId: C.phones.id, dynamicAttributes: {}, title: 'Subtree zzsub phone listing' });
    const rent = await mk(s.accessToken, { listingType: 'RENT', title: 'Subtree zzsub rent listing' });
    expect(ids(await search({ q: 'zzsub', categoryId: C.vehicles.id })).sort()).toEqual([car.id, rent.id].sort());
    expect(ids(await search({ q: 'zzsub', categoryId: C.electronics.id }))).toEqual([ph.id]);
    expect(ids(await search({ q: 'zzsub', type: 'RENT' }))).toEqual([rent.id]);
    const otherCity = await db.place.create({ data: { level: 'CITY', nameEn: 'Elsewhere', nameAr: 'مكان' } as never });
    await db.listing.update({ where: { id: car.id }, data: { cityId: otherCity.id } });
    expect(ids(await search({ q: 'zzsub', cityId: otherCity.id }))).toEqual([car.id]);
  });

  it('dynamic filters: select, number range, boolean, multi-select; unknown / non-filterable keys ignored', async () => {
    const s = await mkUser();
    const t = await mk(s.accessToken, { title: 'Filter zzfil toyota 2015', dynamicAttributes: { make: 'toyota', year: 2015, dutyPaid: true, features: ['sunroof', 'leather'], color: 'red' } });
    const h = await mk(s.accessToken, { title: 'Filter zzfil hyundai 2020', dynamicAttributes: { make: 'hyundai', year: 2020, dutyPaid: false, features: ['camera'], color: 'blue' } });
    const k = await mk(s.accessToken, { title: 'Filter zzfil kia 2010', dynamicAttributes: { make: 'kia', year: 2010 } });
    const f = async (filters: unknown) => ids(await search({ q: 'zzfil', filters: JSON.stringify(filters) })).sort();
    expect(await f({ make: 'toyota' })).toEqual([t.id]);
    expect(await f({ year: { min: 2014, max: 2021 } })).toEqual([t.id, h.id].sort());
    expect(await f({ year: { min: 2018 } })).toEqual([h.id]);
    expect(await f({ dutyPaid: true })).toEqual([t.id]);
    expect(await f({ features: ['camera', 'sunroof'] })).toEqual([t.id, h.id].sort()); // any-of
    expect(await f({ make: 'toyota', year: { min: 2018 } })).toEqual([]);
    const all = [t.id, h.id, k.id].sort();
    expect(await f({ color: 'red' })).toEqual(all);        // not filterable → ignored
    expect(await f({ nonsense: 'x' })).toEqual(all);       // unknown key → ignored
    const bad = await search({ q: 'zzfil', filters: '{not json' });
    expect(bad.status).toBeLessThan(500);
  });

  it('price filter: same-currency when no fresh rate; correct conversion (with parentheses) when a fresh rate exists', async () => {
    const s = await mkUser();
    const mkP = (price: number, currency: string, n: string) => mk(s.accessToken, { price, currency, title: `Price zzprice ${n} item` });
    const a = await mkP(100, 'USD', 'a'), b = await mkP(500, 'USD', 'b');
    const c = await mkP(60000, 'SDG', 'c'), d = await mkP(600000, 'SDG', 'd'), e = await mkP(6000, 'SDG', 'e');
    await db.exchangeRate.deleteMany({});
    expect(ids(await search({ q: 'zzprice', currency: 'USD', minPrice: 50, maxPrice: 200 }))).toEqual([a.id]);
    await db.exchangeRate.create({ data: { base: 'USD', quote: 'SDG', rate: 600, effectiveFrom: new Date() } as never });
    const got = ids(await search({ q: 'zzprice', currency: 'USD', minPrice: 50, maxPrice: 200 })).sort();
    expect(got).toEqual([a.id, c.id].sort());        // 100 USD and 60000 SDG (=100 USD)
    [b.id, d.id, e.id].forEach((x) => expect(got).not.toContain(x));
  });

  it('sorts: newest, price_asc, price_desc', async () => {
    const s = await mkUser();
    const x = await mk(s.accessToken, { title: 'Sorting zzsort x', price: 300 });
    const y = await mk(s.accessToken, { title: 'Sorting zzsort y', price: 100 });
    const z = await mk(s.accessToken, { title: 'Sorting zzsort z', price: 200 });
    const now = Date.now();
    await db.listing.update({ where: { id: x.id }, data: { publishedAt: new Date(now - 3 * 3600000) } });
    await db.listing.update({ where: { id: y.id }, data: { publishedAt: new Date(now - 1 * 3600000) } });
    await db.listing.update({ where: { id: z.id }, data: { publishedAt: new Date(now - 2 * 3600000) } });
    expect(ids(await search({ q: 'zzsort', sort: 'newest' }))).toEqual([y.id, z.id, x.id]);
    expect(ids(await search({ q: 'zzsort', sort: 'price_asc' }))).toEqual([y.id, z.id, x.id]);
    expect(ids(await search({ q: 'zzsort', sort: 'price_desc' }))).toEqual([x.id, z.id, y.id]);
  });

  it('pagination: no duplicates or gaps across pages, including ties', async () => {
    const s = await mkUser();
    const made: string[] = [];
    for (let i = 0; i < 7; i++) made.push((await mk(s.accessToken, { title: `Paging zzpage item ${i}` })).id);
    const fixed = new Date(Date.now() - 3600000);
    await db.listing.updateMany({ where: { id: { in: made } }, data: { price: 100, publishedAt: fixed } });   // all tied
    for (const sort of ['newest', 'price_asc', 'relevance']) {
      const seen: string[] = []; let cursor: string | undefined; let pages = 0;
      do {
        const r = await search({ q: 'zzpage', sort, limit: 3, ...(cursor ? { cursor } : {}) });
        expect(r.status).toBe(200);
        seen.push(...ids(r)); cursor = r.body.nextCursor ?? undefined; pages++;
        expect(pages).toBeLessThan(10);
      } while (cursor);
      expect(seen.length, `sort=${sort}`).toBe(7);
      expect(new Set(seen).size, `duplicates with sort=${sort}`).toBe(7);
      expect(seen.sort()).toEqual([...made].sort());
    }
  });

  it('geo: radius is a CIRCLE (bbox corners excluded), distance sort ascending, distanceKm present', async () => {
    const s = await mkUser();
    const near = await mk(s.accessToken, { title: 'Geo zzgeo near', lat: 15.505, lng: 32.505 });
    const mid = await mk(s.accessToken, { title: 'Geo zzgeo mid', lat: 15.55, lng: 32.55 });
    const corner = await mk(s.accessToken, { title: 'Geo zzgeo corner', lat: 15.58, lng: 32.58 }); // inside bbox, ~12.3 km away
    const far = await mk(s.accessToken, { title: 'Geo zzgeo far', lat: 16.5, lng: 33.5 });
    const r = await search({ q: 'zzgeo', lat: 15.5, lng: 32.5, radiusKm: 10, sort: 'distance' });
    expect(r.status).toBe(200);
    expect(ids(r)).toEqual([near.id, mid.id]);
    expect(ids(r)).not.toContain(corner.id);
    expect(ids(r)).not.toContain(far.id);
    const d = r.body.items.map((i: any) => i.distanceKm);
    expect(d[0]).toBeLessThan(d[1]);
    expect(typeof d[0]).toBe('number');
    const wide = await search({ q: 'zzgeo', lat: 15.5, lng: 32.5, radiusKm: 500, sort: 'distance' });
    expect(ids(wide)).toEqual([near.id, mid.id, corner.id, far.id]);
  });

  it('blocked users are excluded in both directions; isFavorite only for signed-in viewers', async () => {
    const seller = await mkUser(); const buyer = await mkUser(); const other = await mkUser();
    const l = await mk(seller.accessToken, { title: 'Blocking zzblock listing' });
    const o = await mk(other.accessToken, { title: 'Blocking zzblock other listing' });
    expect((await search({ q: 'zzblock' })).body.items.length).toBe(2);
    await request(app).post(`${API}/listings/${o.id}/favorite`).set(auth(buyer.accessToken));
    const before = await search({ q: 'zzblock' }, buyer.accessToken);
    expect(before.body.items.find((i: any) => i.id === o.id).isFavorite).toBe(true);
    expect(before.body.items.find((i: any) => i.id === l.id).isFavorite).toBe(false);
    expect(await search({ q: 'zzblock' }).then((r) => r.body.items[0].isFavorite)).toBeUndefined();
    expect((await request(app).post(`${API}/users/${seller.user.id}/block`).set(auth(buyer.accessToken))).status).toBeLessThan(300);
    expect(ids(await search({ q: 'zzblock' }, buyer.accessToken))).toEqual([o.id]);
    expect(ids(await search({ q: 'zzblock' }, seller.accessToken))).not.toContain(undefined);
    expect(ids(await search({ q: 'zzblock' }))).toContain(l.id);       // guests still see it
  });
});

describe('Search: suggest, home, recommendations, nearby', () => {
  it('suggest returns ≤5 matching titles and requires q', async () => {
    const s = await mkUser();
    for (let i = 0; i < 7; i++) await mk(s.accessToken, { title: `Suggest zzsug candidate number ${i}` });
    const r = await request(app).get(`${API}/search/suggest`).query({ q: 'zzsug' });
    expect(r.status).toBe(200);
    const list = listOf(r.body);
    expect(list.length).toBeGreaterThan(0);
    expect(list.length).toBeLessThanOrEqual(5);
    expect((await request(app).get(`${API}/search/suggest`)).status).toBe(400);
  });

  it('home: banners placeholder, categories, recent (active only), popular, nearby only with coordinates', async () => {
    const s = await mkUser();
    const a = await mk(s.accessToken, { title: 'Home zzhome active listing', lat: 15.5, lng: 32.5 });
    const gone = await mk(s.accessToken, { title: 'Home zzhome sold listing' });
    await db.listing.update({ where: { id: gone.id }, data: { status: 'SOLD' } });
    const r = await request(app).get(`${API}/home`);
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body.banners)).toBe(true);
    expect(r.body.categories).toBeTruthy();
    const recent = (r.body.recent ?? []).map((x: any) => x.id);
    expect(recent).toContain(a.id);
    expect(recent).not.toContain(gone.id);
    expect(Array.isArray(r.body.popular)).toBe(true);
    expect(r.body.nearby).toBeUndefined();
    const geo = await request(app).get(`${API}/home`).query({ lat: 15.5, lng: 32.5 });
    expect((geo.body.nearby ?? []).map((x: any) => x.id)).toContain(a.id);
    const keys = new Set<string>(); collectKeys(geo.body, keys);
    expect(keys.has('phone')).toBe(false);
  });

  it('nearby and recommendations return lists (recommendations lean on favorites)', async () => {
    const s = await mkUser(); const b = await mkUser();
    const car = await mk(s.accessToken, { title: 'Reco zzreco car one' });
    await mk(s.accessToken, { categoryId: C.phones.id, dynamicAttributes: {}, title: 'Reco zzreco phone one' });
    const near = await request(app).get(`${API}/nearby`).query({ lat: 15.5, lng: 32.5, radiusKm: 5 });
    expect(near.status).toBe(200);
    expect(ids(near)).toContain(car.id);
    expect((await request(app).get(`${API}/nearby`).query({ lat: 15.5 })).status).toBe(400);
    await request(app).post(`${API}/listings/${car.id}/favorite`).set(auth(b.accessToken));
    const rec = await request(app).get(`${API}/recommendations`).set(auth(b.accessToken));
    expect(rec.status).toBe(200);
    expect(Array.isArray(rec.body.items)).toBe(true);
    expect((await request(app).get(`${API}/recommendations`)).status).toBe(200);
  });
});

describe('Search: compare, similar, price insight', () => {
  it('compare: matrix for 2 cars; count / mismatch / not-supported errors', async () => {
    const s = await mkUser();
    const a = await mk(s.accessToken, { title: 'Compare zzcmp a', dynamicAttributes: { make: 'toyota', year: 2015, mileage: 90000 } });
    const b = await mk(s.accessToken, { title: 'Compare zzcmp b', dynamicAttributes: { make: 'kia', year: 2019, mileage: 40000 } });
    const p1 = await mk(s.accessToken, { categoryId: C.phones.id, dynamicAttributes: {}, title: 'Compare zzcmp phone 1' });
    const p2 = await mk(s.accessToken, { categoryId: C.phones.id, dynamicAttributes: {}, title: 'Compare zzcmp phone 2' });
    const ok = await request(app).get(`${API}/compare`).query({ ids: `${a.id},${b.id}` });
    expect(ok.status).toBe(200);
    expect(ok.body.columns).toHaveLength(2);
    const rowKeys = ok.body.rows.map((r: any) => r.key);
    expect(rowKeys).toEqual(expect.arrayContaining(['make', 'year']));
    const make = ok.body.rows.find((r: any) => r.key === 'make');
    expect(make.values).toEqual(['toyota', 'kia']);
    const err = async (q: string) => { const r = await request(app).get(`${API}/compare`).query({ ids: q }); return { s: r.status, c: r.body.error?.code }; };
    expect(await err(a.id)).toEqual({ s: 422, c: 'COMPARE_COUNT' });
    expect(await err([a.id, b.id, p1.id, p2.id, a.id].join(','))).toEqual({ s: 422, c: 'COMPARE_COUNT' });
    expect(await err(`${a.id},${p1.id}`)).toEqual({ s: 422, c: 'COMPARE_MISMATCH' });
    expect(await err(`${p1.id},${p2.id}`)).toEqual({ s: 422, c: 'COMPARE_NOT_SUPPORTED' });
  });

  it('similar: same category, price within ±30%, never contains the listing itself, ≤ 10', async () => {
    const s = await mkUser();
    const me = await mk(s.accessToken, { title: 'Similar zzsim target', price: 5000 });
    const near = await mk(s.accessToken, { title: 'Similar zzsim near price', price: 5200 });
    const dear = await mk(s.accessToken, { title: 'Similar zzsim far price', price: 100000 });
    await mk(s.accessToken, { categoryId: C.phones.id, dynamicAttributes: {}, title: 'Similar zzsim other category', price: 5000 });
    const r = await request(app).get(`${API}/listings/${me.id}/similar`);
    expect(r.status).toBe(200);
    const got = ids(r);
    expect(got).toContain(near.id);
    expect(got).not.toContain(me.id);
    expect(got).not.toContain(dear.id);
    expect(got.length).toBeLessThanOrEqual(10);
  });

  it('price insight: unavailable below the comparable minimum; BELOW / FAIR / ABOVE with enough data', async () => {
    const s = await mkUser();
    const lone = await mk(s.accessToken, { categoryId: C.phones.id, dynamicAttributes: {}, title: 'Insight zzins lone phone' });
    const r0 = await request(app).get(`${API}/listings/${lone.id}/price-insight`);
    expect(r0.status).toBe(200);
    expect(r0.body.available).toBe(false);

    const comps: string[] = [];
    for (let i = 0; i < 9; i++) comps.push((await mk(s.accessToken, { title: `Insight zzins comparable ${i}`, dynamicAttributes: { make: 'toyota', year: 2015 } })).id);
    await db.listing.updateMany({ where: { id: { in: comps } }, data: { price: 5000 } });
    const label = async (price: number) => {
      const t = await mk(s.accessToken, { title: `Insight zzins target ${price}`, dynamicAttributes: { make: 'toyota', year: 2016 } });
      await db.listing.update({ where: { id: t.id }, data: { price } });
      const r = await request(app).get(`${API}/listings/${t.id}/price-insight`);
      expect(r.status).toBe(200);
      return r.body;
    };
    const below = await label(3000);
    expect(below.available).toBe(true);
    expect(below.n).toBeGreaterThanOrEqual(8);
    expect(below.median).toBe(5000);
    expect(below.label).toBe('BELOW');
    expect((await label(5100)).label).toBe('FAIR');
    expect((await label(9000)).label).toBe('ABOVE');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// SAVED SEARCHES & FAVORITES
// ═════════════════════════════════════════════════════════════════════════════
describe('Saved searches', () => {
  it('CRUD, ownership, limit of 20, verified-only create', async () => {
    const u = await mkUser(); const other = await mkUser();
    const c = await request(app).post(`${API}/saved-searches`).set(auth(u.accessToken)).send({ name: 'Corollas', query: { q: 'corolla' } });
    expect(OK, JSON.stringify(c.body)).toContain(c.status);
    const id = c.body.id;
    expect(listOf((await request(app).get(`${API}/saved-searches`).set(auth(u.accessToken))).body).map((x) => x.id)).toEqual([id]);
    const p = await request(app).patch(`${API}/saved-searches/${id}`).set(auth(u.accessToken)).send({ name: 'Renamed', frequency: 'DAILY' });
    expect(p.status).toBe(200);
    expect((await db.savedSearch.findUnique({ where: { id } }))!.frequency).toBe('DAILY');
    expect((await request(app).patch(`${API}/saved-searches/${id}`).set(auth(other.accessToken)).send({ name: 'x' })).status).toBe(404);
    expect((await request(app).delete(`${API}/saved-searches/${id}`).set(auth(other.accessToken))).status).toBe(404);
    expect((await request(app).delete(`${API}/saved-searches/${id}`).set(auth(u.accessToken))).status).toBeLessThan(300);
    expect(await db.savedSearch.count({ where: { userId: u.user.id } })).toBe(0);

    for (let i = 0; i < 20; i++) await request(app).post(`${API}/saved-searches`).set(auth(u.accessToken)).send({ name: `s${i}`, query: { q: `q${i}` } });
    const over = await request(app).post(`${API}/saved-searches`).set(auth(u.accessToken)).send({ name: 'one too many', query: { q: 'x' } });
    expect(over.status).toBe(422);
    expect(over.body.error.code).toBe('SAVED_SEARCH_LIMIT');

    const unverified = await mkUser({ verified: false });
    expect((await request(app).post(`${API}/saved-searches`).set(auth(unverified.accessToken)).send({ name: 'x', query: {} })).status).toBe(403);
    expect((await request(app).get(`${API}/saved-searches`)).status).toBe(401);
  });

  it('invalid saved-search queries are rejected with 400 (same schema as /search)', async () => {
    const u = await mkUser();
    const r = await request(app).post(`${API}/saved-searches`).set(auth(u.accessToken)).send({ name: 'bad', query: { type: 'NOPE', limit: 999 } });
    expect(r.status).toBe(400);
  });

  it('INSTANT: a matching new listing notifies the saver once; non-matching and own listings do not', async () => {
    const seller = await mkUser(); const buyer = await mkUser();
    await request(app).post(`${API}/saved-searches`).set(auth(buyer.accessToken)).send({ name: 'Corolla', query: { q: 'zzsaved', categoryId: C.cars.id } });
    await request(app).post(`${API}/saved-searches`).set(auth(seller.accessToken)).send({ name: 'mine', query: { q: 'zzsaved' } });
    const hit = await mk(seller.accessToken, { title: 'Brand new zzsaved corolla listing' });
    await mk(seller.accessToken, { title: 'Totally unrelated words only' });
    const n = await waitNotif(buyer.user.id, 'saved_search_match');
    expect(n.data).toMatchObject({ listingId: hit.id });
    await onListingActivated(hit.id);                       // re-run: dedupe key ss:<saved>:<listing>
    await settle(500);
    expect(await notifCount(buyer.user.id, 'saved_search_match')).toBe(1);
    expect(await notifCount(seller.user.id, 'saved_search_match')).toBe(0);
  });
});

describe('Favorites', () => {
  it('add is idempotent (favoriteCount only counts once), remove is idempotent, 404 for hidden listings', async () => {
    const s = await mkUser(); const b = await mkUser();
    const l = await mk(s.accessToken);
    const count = async () => (await db.listing.findUnique({ where: { id: l.id } }))!.favoriteCount;
    expect((await request(app).post(`${API}/listings/${l.id}/favorite`).set(auth(b.accessToken))).status).toBeLessThan(300);
    expect((await request(app).post(`${API}/listings/${l.id}/favorite`).set(auth(b.accessToken))).status).toBeLessThan(300);
    await Promise.all([1, 2, 3].map(() => request(app).post(`${API}/listings/${l.id}/favorite`).set(auth(b.accessToken))));
    expect(await count()).toBe(1);
    expect(await db.favorite.count({ where: { listingId: l.id } })).toBe(1);
    expect((await request(app).delete(`${API}/listings/${l.id}/favorite`).set(auth(b.accessToken))).status).toBeLessThan(300);
    expect((await request(app).delete(`${API}/listings/${l.id}/favorite`).set(auth(b.accessToken))).status).toBeLessThan(300);
    expect(await count()).toBe(0);
    const draft = await mk(s.accessToken, { status: 'DRAFT', title: 'Draft favorite attempt listing' });
    expect((await request(app).post(`${API}/listings/${draft.id}/favorite`).set(auth(b.accessToken))).status).toBe(404);
    expect((await request(app).post(`${API}/listings/${l.id}/favorite`)).status).toBe(401);
  });

  it('GET /me/favorites: priceAtSave, priceDropped, unavailable stubs, and real pagination', async () => {
    const s = await mkUser(); const b = await mkUser();
    const made: any[] = [];
    for (let i = 0; i < 5; i++) {
      const l = await mk(s.accessToken, { title: `Fav zzfav listing ${i}`, price: 1000 + i });
      made.push(l);
      await request(app).post(`${API}/listings/${l.id}/favorite`).set(auth(b.accessToken));
      await settle(15);
    }
    await db.listing.update({ where: { id: made[0].id }, data: { price: 500 } });                  // dropped
    await db.listing.update({ where: { id: made[1].id }, data: { status: 'HIDDEN' } });             // unavailable
    await db.listing.update({ where: { id: made[2].id }, data: { status: 'SOLD' } });               // still shown
    const seen: any[] = []; let cursor: string | undefined; let pages = 0;
    do {
      const r = await request(app).get(`${API}/me/favorites`).query({ limit: 2, ...(cursor ? { cursor } : {}) }).set(auth(b.accessToken));
      expect(r.status).toBe(200);
      seen.push(...listOf(r.body)); cursor = r.body.nextCursor ?? undefined; pages++;
      expect(pages).toBeLessThan(10);
    } while (cursor);
    expect(seen.map((x) => x.id).sort()).toEqual(made.map((x) => x.id).sort());
    expect(pages).toBe(3);
    const byId = Object.fromEntries(seen.map((x) => [x.id, x]));
    expect(byId[made[0].id].priceDropped).toBe(true);
    expect(Number(byId[made[0].id].priceAtSave)).toBe(1000);
    expect(byId[made[1].id]).toMatchObject({ unavailable: true });
    expect(byId[made[1].id].title).toBeUndefined();
    expect(byId[made[2].id].status).toBe('SOLD');
  });

  it('price drop notifies favoriters only on a decrease; sold / suspended notify as unavailable', async () => {
    const s = await mkUser(); const b = await mkUser(); const stranger = await mkUser();
    const l = await mk(s.accessToken, { price: 5000 });
    await request(app).post(`${API}/listings/${l.id}/favorite`).set(auth(b.accessToken));
    expect((await request(app).patch(`${API}/listings/${l.id}`).set(auth(s.accessToken)).send({ price: 6000 })).status).toBe(200);
    await settle(500);
    expect(await notifCount(b.user.id, 'price_drop')).toBe(0);
    expect((await request(app).patch(`${API}/listings/${l.id}`).set(auth(s.accessToken)).send({ price: 4500 })).status).toBe(200);
    await waitNotif(b.user.id, 'price_drop');
    expect(await notifCount(stranger.user.id, 'price_drop')).toBe(0);
    expect(await notifCount(s.user.id, 'price_drop')).toBe(0);

    expect(OK).toContain((await request(app).post(`${API}/listings/${l.id}/sold`).set(auth(s.accessToken))).status);
    await waitNotif(b.user.id, 'listing_unavailable');

    const l2 = await mk(s.accessToken, { title: 'Second favorite listing zz' });
    await request(app).post(`${API}/listings/${l2.id}/favorite`).set(auth(b.accessToken));
    await db.listing.update({ where: { id: l2.id }, data: { status: 'SUSPENDED' } });
    await onListingStatusChanged(l2.id, 'ACTIVE', 'SUSPENDED');
    const ls = await waitNotif(s.user.id, 'listing_status');
    expect(JSON.stringify(ls.data)).toContain('SUSPENDED');
    expect(JSON.stringify(ls)).not.toContain(PHONE_DIGITS);
    expect(await notifCount(b.user.id, 'listing_unavailable')).toBe(2);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// CHAT (REST)
// ═════════════════════════════════════════════════════════════════════════════
describe('Chat: thread creation rules', () => {
  it('creates once (201 then 200 with the same id), optional first message, concurrency safe', async () => {
    const s = await mkUser(); const b = await mkUser();
    const l = await mk(s.accessToken);
    const r1 = await request(app).post(`${API}/threads`).set(auth(b.accessToken)).send({ listingId: l.id, message: 'Is it still available?' });
    expect(r1.status).toBe(201);
    const id = (r1.body.thread ?? r1.body).id;
    const r2 = await request(app).post(`${API}/threads`).set(auth(b.accessToken)).send({ listingId: l.id });
    expect(r2.status).toBe(200);
    expect((r2.body.thread ?? r2.body).id).toBe(id);
    expect((await msgs(b.accessToken, id)).map((m) => m.body)).toEqual(['Is it still available?']);

    const b2 = await mkUser();
    const rs = await Promise.all([1, 2, 3].map(() => request(app).post(`${API}/threads`).set(auth(b2.accessToken)).send({ listingId: l.id })));
    rs.forEach((r) => expect(OK, JSON.stringify(r.body)).toContain(r.status));
    expect(new Set(rs.map((r) => (r.body.thread ?? r.body).id)).size).toBe(1);
    expect(await db.chatThread.count({ where: { listingId: l.id, buyerId: b2.user.id } })).toBe(1);
  });

  it('refuses: own listing, unavailable listing, chat disabled, blocked either way, unverified, anonymous', async () => {
    const s = await mkUser(); const b = await mkUser();
    const l = await mk(s.accessToken);
    const open = (token: string, listingId: string) => request(app).post(`${API}/threads`).set(auth(token)).send({ listingId });
    const own = await open(s.accessToken, l.id);
    expect([own.status, own.body.error.code]).toEqual([422, 'CANNOT_MESSAGE_SELF']);
    const draft = await mk(s.accessToken, { status: 'DRAFT', title: 'Draft chat target listing' });
    const un = await open(b.accessToken, draft.id);
    expect([un.status, un.body.error.code]).toEqual([422, 'LISTING_UNAVAILABLE']);
    const nochat = await mk(s.accessToken, { contactOptions: { call: true, whatsapp: true, chat: false }, title: 'Chat disabled listing here' });
    const dis = await open(b.accessToken, nochat.id);
    expect([dis.status, dis.body.error.code]).toEqual([403, 'CHAT_DISABLED']);
    const unverified = await mkUser({ verified: false });
    const uv = await open(unverified.accessToken, l.id);
    expect([uv.status, uv.body.error.code]).toEqual([403, 'EMAIL_NOT_VERIFIED']);
    expect((await request(app).post(`${API}/threads`).send({ listingId: l.id })).status).toBe(401);

    await request(app).post(`${API}/users/${s.user.id}/block`).set(auth(b.accessToken));      // buyer blocks seller
    const blocked1 = await open(b.accessToken, l.id);
    expect([blocked1.status, blocked1.body.error.code]).toEqual([403, 'CANNOT_MESSAGE_USER']);
    const c = await mkUser();
    await request(app).post(`${API}/users/${c.user.id}/block`).set(auth(s.accessToken));      // seller blocks buyer c
    const blocked2 = await open(c.accessToken, l.id);
    expect([blocked2.status, blocked2.body.error.code]).toEqual([403, 'CANNOT_MESSAGE_USER']);
  });
});

describe('Chat: messages', () => {
  it('delivers, unread counters, inbox shape, read receipts, notification to the recipient', async () => {
    const { seller, buyer, listing, thread } = await chatPair({ title: 'Inbox shape listing zz' });
    const m = await send(buyer.accessToken, thread.id, { body: 'Hello seller', idempotencyKey: 'k1' });
    expect(OK, JSON.stringify(m.body)).toContain(m.status);
    expect(m.body.body).toBe('Hello seller');
    await waitNotif(seller.user.id, 'new_message');
    expect((await request(app).get(`${API}/threads/unread-count`).set(auth(seller.accessToken))).body.count).toBe(1);
    expect((await request(app).get(`${API}/threads/unread-count`).set(auth(buyer.accessToken))).body.count).toBe(0);

    const inbox = await request(app).get(`${API}/threads`).set(auth(seller.accessToken));
    expect(inbox.status).toBe(200);
    const row = listOf(inbox.body)[0];
    expect(row.id).toBe(thread.id);
    expect(row.unreadCount).toBe(1);
    expect(row.lastMessage.body).toBe('Hello seller');
    expect(row.counterpart.id).toBe(buyer.user.id);
    expect(row.listing).toMatchObject({ id: listing.id, state: 'ACTIVE' });
    expect((await request(app).get(`${API}/threads`).query({ role: 'buyer' }).set(auth(seller.accessToken))).body.data).toHaveLength(0);
    expect(listOf((await request(app).get(`${API}/threads`).query({ role: 'seller' }).set(auth(seller.accessToken))).body)).toHaveLength(1);

    expect((await request(app).post(`${API}/threads/${thread.id}/read`).set(auth(seller.accessToken))).status).toBe(200);
    expect((await request(app).get(`${API}/threads/unread-count`).set(auth(seller.accessToken))).body.count).toBe(0);
    const stored = (await msgs(seller.accessToken, thread.id))[0];
    expect(stored.readAt).toBeTruthy();
    await db.listing.update({ where: { id: listing.id }, data: { status: 'SOLD' } });
    expect(listOf((await request(app).get(`${API}/threads`).set(auth(seller.accessToken))).body)[0].listing.state).toBe('SOLD');
  });

  it('GET messages default = the LATEST 30 oldest→newest; ?after and ?before page correctly', async () => {
    const { buyer, thread } = await chatPair();
    const made: any[] = [];
    for (let i = 1; i <= 35; i++) made.push((await send(buyer.accessToken, thread.id, { body: `m${i}` })).body);
    const latest = await msgs(buyer.accessToken, thread.id);
    expect(latest).toHaveLength(30);
    expect(latest[0].body).toBe('m6');
    expect(latest[29].body).toBe('m35');
    const after = await msgs(buyer.accessToken, thread.id, { after: made[32].id });
    expect(after.map((m) => m.body)).toEqual(['m34', 'm35']);
    const before = await msgs(buyer.accessToken, thread.id, { before: made[5].id, limit: 3 });
    expect(before.map((m) => m.body)).toEqual(['m3', 'm4', 'm5']);
  });

  it('idempotency: same key ×3 (sequential and parallel) ⇒ exactly one message, one notification; replays are never rate limited', async () => {
    const { seller, buyer, thread } = await chatPair();
    const r = [];
    for (let i = 0; i < 3; i++) r.push(await send(buyer.accessToken, thread.id, { body: 'once only', idempotencyKey: 'same-key' }));
    r.forEach((x) => expect(OK).toContain(x.status));
    expect(new Set(r.map((x) => x.body.id)).size).toBe(1);
    const par = await Promise.all([1, 2, 3].map(() => send(buyer.accessToken, thread.id, { body: 'parallel once', idempotencyKey: 'par-key' })));
    par.forEach((x) => expect(OK, JSON.stringify(x.body)).toContain(x.status));
    expect(new Set(par.map((x) => x.body.id)).size).toBe(1);
    expect(await db.chatMessage.count({ where: { threadId: thread.id } })).toBe(2);
    await settle(400);
    expect(await notifCount(seller.user.id, 'new_message')).toBe(1);          // minute-bucket dedupe

    await setS('limits.messagesPerMinute', 3);                                // 2 sent so far
    const third = await send(buyer.accessToken, thread.id, { body: 'third', idempotencyKey: 'k3' });
    expect(OK).toContain(third.status);
    const replay = await send(buyer.accessToken, thread.id, { body: 'third', idempotencyKey: 'k3' });
    expect(OK, `replay must not be throttled: ${JSON.stringify(replay.body)}`).toContain(replay.status);
    expect(replay.body.id).toBe(third.body.id);
    const fresh = await send(buyer.accessToken, thread.id, { body: 'fourth', idempotencyKey: 'k4' });
    expect(fresh.status).toBe(429);
    expect(fresh.body.error.code).toBe('MESSAGE_RATE_LIMIT');
  });

  it('validation: empty / too long text, image rules, banned phrases, per-recipient throttle, spam flag', async () => {
    const { seller, buyer, thread } = await chatPair();
    expect((await send(buyer.accessToken, thread.id, { body: '   ' })).status).toBe(400);
    expect((await send(buyer.accessToken, thread.id, { body: 'x'.repeat(2001) })).status).toBe(400);
    expect((await send(buyer.accessToken, thread.id, { type: 'IMAGE' })).status).toBe(400);
    const foreign = await jpegUpload(seller.accessToken);
    expect((await send(buyer.accessToken, thread.id, { type: 'IMAGE', attachmentMediaId: foreign.id })).status).toBe(400);
    const own = await jpegUpload(buyer.accessToken);
    const img = await send(buyer.accessToken, thread.id, { type: 'IMAGE', attachmentMediaId: own.id });
    expect(OK, JSON.stringify(img.body)).toContain(img.status);
    expect(img.body.attachmentUrl).toBe(own.url);
    expect((await db.mediaAsset.findUnique({ where: { id: own.id } }))!.attachedAt).not.toBeNull();

    await setS('chat.bannedPhrases', ['ForbiddenWord']);
    const blocked = await send(buyer.accessToken, thread.id, { body: 'this has a forbiddenword inside' });
    expect([blocked.status, blocked.body.error.code]).toEqual([422, 'MESSAGE_BLOCKED']);
    await setS('chat.bannedPhrases', []);

    const spam = await send(buyer.accessToken, thread.id, { body: 'see https://a.example https://b.example https://c.example' });
    expect(OK).toContain(spam.status);
    await waitFor(() => db.analyticsEvent.findFirst({ where: { type: 'chat_spam_flag', userId: buyer.user.id } }));

    await setS('limits.messagesPerMinutePerRecipient', 2);
    const before = await db.chatMessage.count({ where: { senderId: seller.user.id } });
    expect(before).toBe(0);
    const t1 = await send(seller.accessToken, thread.id, { body: 'r1' });
    const t2 = await send(seller.accessToken, thread.id, { body: 'r2' });
    const t3 = await send(seller.accessToken, thread.id, { body: 'r3' });
    expect(OK).toContain(t1.status); expect(OK).toContain(t2.status);
    expect([t3.status, t3.body.error.code]).toEqual([429, 'MESSAGE_RATE_LIMIT']);
  });

  it('only participants can touch a thread (404 for everyone else, never 403)', async () => {
    const { thread } = await chatPair();
    const x = await mkUser();
    const t = x.accessToken;
    const statuses = [
      (await request(app).get(`${API}/threads/${thread.id}`).set(auth(t))).status,
      (await request(app).get(`${API}/threads/${thread.id}/messages`).set(auth(t))).status,
      (await request(app).post(`${API}/threads/${thread.id}/read`).set(auth(t))).status,
      (await request(app).patch(`${API}/threads/${thread.id}/mute`).set(auth(t)).send({ muted: true })).status,
      (await send(t, thread.id, { body: 'intruder' })).status,
      (await request(app).post(`${API}/threads/${thread.id}/offers`).set(auth(t)).send({ amount: 10, currency: 'USD' })).status,
      (await request(app).get(`${API}/threads/00000000-0000-0000-0000-000000000000`).set(auth(t))).status,
    ];
    expect(statuses).toEqual([404, 404, 404, 404, 404, 404, 404]);
    expect((await request(app).get(`${API}/threads/${thread.id}`)).status).toBe(401);
  });

  it('PRIVACY: thread and message payloads never expose phone, exact coordinates or internal listing fields', async () => {
    const { seller, buyer, thread, listing } = await chatPair({ isApproxLocation: true, approxRadiusM: 500, lat: 15.123457, lng: 32.654321, title: 'Privacy thread listing zz' });
    await db.listing.update({ where: { id: listing.id }, data: { vehicleVin: 'VIN-SECRET-123', ownershipDocKey: 'docs/secret-ownership.pdf', riskScore: 42 } as never });
    await send(buyer.accessToken, thread.id, { body: 'hi' });
    await send(seller.accessToken, thread.id, { body: 'hello' });
    const payloads = [
      (await request(app).get(`${API}/threads/${thread.id}`).set(auth(buyer.accessToken))).body,
      (await request(app).get(`${API}/threads`).set(auth(buyer.accessToken))).body,
      (await request(app).get(`${API}/threads/${thread.id}/messages`).set(auth(buyer.accessToken))).body,
    ];
    for (const p of payloads) {
      const s = JSON.stringify(p);
      for (const secret of ['15.123457', '32.654321', 'VIN-SECRET-123', 'secret-ownership', PHONE_DIGITS, seller.email]) expect(s, `leaked ${secret}`).not.toContain(secret);
      const keys = new Set<string>(); collectKeys(p, keys);
      for (const k of ['phone', 'verifiedPhone', 'email', 'lat', 'lng', 'vehicleVin', 'ownershipDocKey', 'riskScore', 'scan', 'idempotencyKey', 'handledByStaffId', 'passwordHash'])
        expect(keys.has(k), `forbidden key "${k}"`).toBe(false);
    }
  });

  it('mute suppresses push/notification for the muter only; unmute restores it', async () => {
    const { seller, buyer, thread } = await chatPair();
    expect((await request(app).patch(`${API}/threads/${thread.id}/mute`).set(auth(buyer.accessToken)).send({ muted: true })).status).toBe(200);
    await send(seller.accessToken, thread.id, { body: 'while muted' });
    await settle(500);
    expect(await notifCount(buyer.user.id, 'new_message')).toBe(0);
    await request(app).patch(`${API}/threads/${thread.id}/mute`).set(auth(buyer.accessToken)).send({ muted: false });
    await send(seller.accessToken, thread.id, { body: 'after unmute' });
    await waitNotif(buyer.user.id, 'new_message');
  });

  it('blocking after a thread exists stops messages both ways and hides the thread from the blocker', async () => {
    const { seller, buyer, thread } = await chatPair();
    await send(buyer.accessToken, thread.id, { body: 'before the block' });
    await request(app).post(`${API}/users/${seller.user.id}/block`).set(auth(buyer.accessToken));
    const a = await send(seller.accessToken, thread.id, { body: 'blocked sender' });
    const b = await send(buyer.accessToken, thread.id, { body: 'blocker sending' });
    expect([a.status, a.body.error.code]).toEqual([403, 'CANNOT_MESSAGE_USER']);
    expect([b.status, b.body.error.code]).toEqual([403, 'CANNOT_MESSAGE_USER']);
    expect(listOf((await request(app).get(`${API}/threads`).set(auth(buyer.accessToken))).body)).toHaveLength(0);
  });

  it('unverified-email users cannot send messages or offers (REST)', async () => {
    const { seller, thread } = await chatPair();
    const unverified = await mkUser({ verified: false });
    await db.chatThread.update({ where: { id: thread.id }, data: { buyerId: unverified.user.id } });
    const m = await send(unverified.accessToken, thread.id, { body: 'hello' });
    expect([m.status, m.body.error.code]).toEqual([403, 'EMAIL_NOT_VERIFIED']);
    expect(await db.chatMessage.count({ where: { threadId: thread.id } })).toBe(0);
    expect(seller.user.id).toBeTruthy();
  });
});

describe('Chat: offers', () => {
  it('full flow: offer → counter → accept; both sides see the agreed price; notifications fire', async () => {
    const { seller, buyer, thread } = await chatPair({ price: 5000, currency: 'USD' });
    const o1 = await request(app).post(`${API}/threads/${thread.id}/offers`).set(auth(buyer.accessToken)).send({ amount: 4000, currency: 'USD' });
    expect(OK, JSON.stringify(o1.body)).toContain(o1.status);
    const id1 = o1.body.offer.id;
    expect(o1.body.offer.status).toBe('PENDING');
    await waitNotif(seller.user.id, 'new_offer');
    const pend = await request(app).post(`${API}/threads/${thread.id}/offers`).set(auth(buyer.accessToken)).send({ amount: 4100, currency: 'USD' });
    expect([pend.status, pend.body.error.code]).toEqual([409, 'OFFER_PENDING']);
    const own = await request(app).post(`${API}/offers/${id1}/accept`).set(auth(buyer.accessToken));
    expect(own.status).toBe(404);                                              // the offerer cannot answer own offer

    const c = await request(app).post(`${API}/offers/${id1}/counter`).set(auth(seller.accessToken)).send({ amount: 4500 });
    expect(OK, JSON.stringify(c.body)).toContain(c.status);
    const id2 = c.body.offer.id;
    expect(id2).not.toBe(id1);
    expect((await db.offer.findUnique({ where: { id: id1 } }))!.status).toBe('COUNTERED');
    expect((await db.offer.findUnique({ where: { id: id2 } }))!.counterOfId).toBe(id1);
    await waitNotif(buyer.user.id, 'offer_countered');
    const again = await request(app).post(`${API}/offers/${id1}/reject`).set(auth(seller.accessToken));
    expect([again.status, again.body.error.code]).toEqual([409, 'OFFER_NOT_PENDING']);

    const acc = await request(app).post(`${API}/offers/${id2}/accept`).set(auth(buyer.accessToken));
    expect(OK, JSON.stringify(acc.body)).toContain(acc.status);
    expect(acc.body.offer.status).toBe('ACCEPTED');
    await waitNotif(seller.user.id, 'offer_accepted');
    for (const who of [buyer, seller]) {
      const all = await msgs(who.accessToken, thread.id);
      const sys = all.filter((m) => m.type === 'SYSTEM');
      expect(sys).toHaveLength(1);
      expect(sys[0].body).toContain('4500');
      expect(all.filter((m) => m.type === 'OFFER')).toHaveLength(2);
    }
  });

  it('rules: amount > 0, currency must match the listing, only the buyer starts, reject works', async () => {
    const { seller, buyer, thread } = await chatPair({ price: 5000, currency: 'USD' });
    const mkOffer = (token: string, amount: number, currency: string) =>
      request(app).post(`${API}/threads/${thread.id}/offers`).set(auth(token)).send({ amount, currency });
    expect((await mkOffer(buyer.accessToken, 0, 'USD')).status).toBe(400);
    expect((await mkOffer(buyer.accessToken, -5, 'USD')).status).toBe(400);
    const cur = await mkOffer(buyer.accessToken, 100, 'SDG');
    expect([cur.status, cur.body.error.code]).toEqual([422, 'OFFER_CURRENCY_MISMATCH']);
    expect([403, 422]).toContain((await mkOffer(seller.accessToken, 4000, 'USD')).status);   // the seller cannot open the bidding
    const ok = await mkOffer(buyer.accessToken, 3000, 'USD');
    expect(OK).toContain(ok.status);
    const rej = await request(app).post(`${API}/offers/${ok.body.offer.id}/reject`).set(auth(seller.accessToken));
    expect(OK).toContain(rej.status);
    expect(rej.body.offer.status).toBe('REJECTED');
    await waitNotif(buyer.user.id, 'offer_rejected');
    expect((await request(app).post(`${API}/offers/00000000-0000-0000-0000-000000000000/accept`).set(auth(seller.accessToken))).status).toBe(404);
  });

  it('two parallel accepts ⇒ exactly one wins (one SYSTEM message)', async () => {
    const { seller, buyer, thread } = await chatPair({ price: 5000, currency: 'USD' });
    const o = await request(app).post(`${API}/threads/${thread.id}/offers`).set(auth(buyer.accessToken)).send({ amount: 4000, currency: 'USD' });
    const rs = await Promise.all([1, 2].map(() => request(app).post(`${API}/offers/${o.body.offer.id}/accept`).set(auth(seller.accessToken))));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409].sort());
    expect(await db.chatMessage.count({ where: { threadId: thread.id, type: 'SYSTEM' } })).toBe(1);
  });

  it('blocked users cannot make or answer offers', async () => {
    const { seller, buyer, thread } = await chatPair({ price: 5000, currency: 'USD' });
    const o = await request(app).post(`${API}/threads/${thread.id}/offers`).set(auth(buyer.accessToken)).send({ amount: 4000, currency: 'USD' });
    await request(app).post(`${API}/users/${buyer.user.id}/block`).set(auth(seller.accessToken));
    const ans = await request(app).post(`${API}/offers/${o.body.offer.id}/accept`).set(auth(seller.accessToken));
    expect(ans.status).toBe(403);
    expect(ans.body.error.code).toBe('CANNOT_MESSAGE_USER');
    const mk2 = await request(app).post(`${API}/threads/${thread.id}/offers`).set(auth(buyer.accessToken)).send({ amount: 3500, currency: 'USD' });
    expect(mk2.status).toBe(403);
  });
});

describe('Chat: quick replies', () => {
  it('CRUD, validation and the 20-item cap', async () => {
    const u = await mkUser();
    const c = await request(app).post(`${API}/me/quick-replies`).set(auth(u.accessToken)).send({ title: 'Hello', body: 'Hi, how can I help?' });
    expect(OK).toContain(c.status);
    const id = c.body.id;
    expect(listOf((await request(app).get(`${API}/me/quick-replies`).set(auth(u.accessToken))).body).map((x) => x.id)).toEqual([id]);
    expect((await request(app).patch(`${API}/me/quick-replies/${id}`).set(auth(u.accessToken)).send({ title: 'Renamed' })).status).toBe(200);
    expect((await request(app).post(`${API}/me/quick-replies`).set(auth(u.accessToken)).send({ title: 'x'.repeat(41), body: 'b' })).status).toBe(400);
    expect((await request(app).patch(`${API}/me/quick-replies/nope`).set(auth(u.accessToken)).send({ title: 'x' })).status).toBe(404);
    expect((await request(app).delete(`${API}/me/quick-replies/${id}`).set(auth(u.accessToken))).status).toBeLessThan(300);
    expect((await request(app).delete(`${API}/me/quick-replies/${id}`).set(auth(u.accessToken))).status).toBe(404);
    for (let i = 0; i < 20; i++) await request(app).post(`${API}/me/quick-replies`).set(auth(u.accessToken)).send({ title: `t${i}`, body: 'b' });
    const over = await request(app).post(`${API}/me/quick-replies`).set(auth(u.accessToken)).send({ title: 'extra', body: 'b' });
    expect([over.status, over.body.error.code]).toEqual([422, 'QUICK_REPLY_LIMIT']);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// CHAT (SOCKETS)
// ═════════════════════════════════════════════════════════════════════════════
describe('Chat: sockets', () => {
  it('rejects missing, invalid and revoked-session tokens', async () => {
    await expect(connect()).rejects.toBeTruthy();
    await expect(connect('not-a-jwt')).rejects.toBeTruthy();
    const u = await mkUser();
    await db.session.updateMany({ where: { userId: u.user.id }, data: { revokedAt: new Date() } });
    await expect(connect(u.accessToken)).rejects.toBeTruthy();
    const ok = await mkUser();
    await expect(connect(ok.accessToken)).resolves.toBeTruthy();
  });

  it('only participants can join a thread room', async () => {
    const { thread } = await chatPair();
    const x = await mkUser();
    const s = await connect(x.accessToken);
    const ack = await joinThread(s, thread.id);
    expect(ack.error).toBe('THREAD_NOT_FOUND');
  });

  it('realtime: message:send ack, message:new within 2 s, delivered receipt, no push when the recipient is in the room', async () => {
    const { seller, buyer, thread } = await chatPair();
    const sb = await connect(buyer.accessToken); const ss = await connect(seller.accessToken);
    expect((await joinThread(sb, thread.id)).ok).toBe(true);
    expect((await joinThread(ss, thread.id)).ok).toBe(true);
    const incoming = waitEvent(ss, 'message:new');
    const ack: any = await new Promise((res) => sb.emit('message:send', { threadId: thread.id, type: 'TEXT', body: 'live hello', idempotencyKey: 'sock-1' }, res));
    expect(ack.ok, JSON.stringify(ack)).toBe(true);
    const evt = await incoming;
    expect(evt.body).toBe('live hello');
    expect(evt.id).toBe(ack.message.id);
    await settle(400);
    expect((await db.chatMessage.findUnique({ where: { id: ack.message.id } }))!.deliveredAt).not.toBeNull();
    expect(await notifCount(seller.user.id, 'new_message')).toBe(0);     // in the room → no push/notification
    expect(vi.mocked(sendPush)).not.toHaveBeenCalled();
  });

  it('REST sends are pushed to sockets too; typing and read receipts are relayed', async () => {
    const { seller, buyer, thread } = await chatPair();
    const sb = await connect(buyer.accessToken); const ss = await connect(seller.accessToken);
    await joinThread(sb, thread.id); await joinThread(ss, thread.id);
    const viaRest = waitEvent(ss, 'message:new');
    await send(buyer.accessToken, thread.id, { body: 'sent over REST' });
    expect((await viaRest).body).toBe('sent over REST');

    const typing = waitEvent(ss, 'typing');
    sb.emit('typing', { threadId: thread.id, isTyping: true });
    expect(await typing).toMatchObject({ threadId: thread.id, isTyping: true, userId: buyer.user.id });

    const read = waitEvent(sb, 'message:read');
    ss.emit('message:read', { threadId: thread.id });
    expect((await read).threadId).toBe(thread.id);
    await waitFor(async () => (await db.chatMessage.findFirst({ where: { threadId: thread.id, readAt: { not: null } } })) ?? null);
  });

  it('offer:updated is emitted to the thread room', async () => {
    const { seller, buyer, thread } = await chatPair({ price: 5000, currency: 'USD' });
    const ss = await connect(seller.accessToken);
    await joinThread(ss, thread.id);
    const evt = waitEvent(ss, 'offer:updated');
    await request(app).post(`${API}/threads/${thread.id}/offers`).set(auth(buyer.accessToken)).send({ amount: 4000, currency: 'USD' });
    expect(await evt).toBeTruthy();
  });

  it('a connected user who has NOT joined the room still gets the in-app notification + push', async () => {
    const { seller, buyer, thread } = await chatPair();
    await connect(seller.accessToken);                      // connected, not in the thread room
    await send(buyer.accessToken, thread.id, { body: 'are you there?' });
    await waitNotif(seller.user.id, 'new_message');
    await waitFor(async () => (vi.mocked(sendPush).mock.calls.length > 0 ? true : null));
  });

  it('socket sends enforce the same rules as REST: verified email, idempotency, blocks', async () => {
    const { seller, buyer, thread } = await chatPair();
    const sb = await connect(buyer.accessToken);
    await joinThread(sb, thread.id);
    const emit = (data: Record<string, unknown>) => new Promise<any>((res) => sb.emit('message:send', { threadId: thread.id, type: 'TEXT', ...data }, res));
    const a = await emit({ body: 'dup', idempotencyKey: 'sk' }); const b = await emit({ body: 'dup', idempotencyKey: 'sk' }); const c = await emit({ body: 'dup', idempotencyKey: 'sk' });
    expect([a.ok, b.ok, c.ok]).toEqual([true, true, true]);
    expect(await db.chatMessage.count({ where: { threadId: thread.id } })).toBe(1);

    const unverified = await mkUser({ verified: false });
    await db.chatThread.update({ where: { id: thread.id }, data: { buyerId: unverified.user.id } });
    const su = await connect(unverified.accessToken);
    await joinThread(su, thread.id);
    const denied: any = await new Promise((res) => su.emit('message:send', { threadId: thread.id, type: 'TEXT', body: 'sneaky' }, res));
    expect(denied.error).toBe('EMAIL_NOT_VERIFIED');
    await request(app).post(`${API}/users/${unverified.user.id}/block`).set(auth(seller.accessToken));
    const ss = await connect(seller.accessToken);
    await joinThread(ss, thread.id);
    const blocked: any = await new Promise((res) => ss.emit('message:send', { threadId: thread.id, type: 'TEXT', body: 'to a blocked user' }, res));
    expect(blocked.error).toBe('CANNOT_MESSAGE_USER');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// NOTIFICATIONS
// ═════════════════════════════════════════════════════════════════════════════
describe('Notifications: feed and endpoints', () => {
  it('lists newest first, localized by Accept-Language, unread filter, mark read, read-all, unread-count, ownership', async () => {
    const u = await mkUser(); const other = await mkUser();
    await notify(u.user.id, 'new_message', { senderName: 'Sara', preview: 'hi there' }, { dedupeKey: 'a' });
    await settle(15);
    await notify(u.user.id, 'new_offer', { amount: 100, currency: 'USD' }, { dedupeKey: 'b' });
    const ar = await request(app).get(`${API}/notifications`).set(auth(u.accessToken)).set('Accept-Language', 'ar');
    const en = await request(app).get(`${API}/notifications`).set(auth(u.accessToken)).set('Accept-Language', 'en');
    expect(ar.status).toBe(200);
    expect(listOf(ar.body).map((n) => n.type)).toEqual(['new_offer', 'new_message']);
    expect(listOf(ar.body)[0].title).toMatch(/[\u0600-\u06FF]/);
    expect(listOf(en.body)[0].title).toMatch(/[A-Za-z]/);
    expect(listOf(ar.body)[0].title).not.toBe(listOf(en.body)[0].title);
    expect((await request(app).get(`${API}/notifications/unread-count`).set(auth(u.accessToken))).body.count).toBe(2);
    const first = listOf(ar.body)[0].id;
    expect((await request(app).post(`${API}/notifications/${first}/read`).set(auth(other.accessToken))).status).toBe(404);
    expect((await request(app).post(`${API}/notifications/${first}/read`).set(auth(u.accessToken))).status).toBe(200);
    expect(listOf((await request(app).get(`${API}/notifications`).query({ unread: 'true' }).set(auth(u.accessToken))).body)).toHaveLength(1);
    expect((await request(app).post(`${API}/notifications/read-all`).set(auth(u.accessToken))).status).toBe(200);
    expect((await request(app).get(`${API}/notifications/unread-count`).set(auth(u.accessToken))).body.count).toBe(0);
    expect((await request(app).get(`${API}/notifications`)).status).toBe(401);
    const keys = new Set<string>(); collectKeys(ar.body, keys);
    expect(keys.has('phone')).toBe(false);
  });

  it('paginates for real (limit 2 over 5 notifications), and dedupe keys prevent duplicates', async () => {
    const u = await mkUser();
    for (let i = 0; i < 5; i++) { await notify(u.user.id, 'new_message', { senderName: `S${i}`, preview: 'p' }, { dedupeKey: `p${i}` }); await settle(15); }
    await notify(u.user.id, 'new_message', { senderName: 'dup', preview: 'p' }, { dedupeKey: 'p0' });
    expect(await db.notification.count({ where: { userId: u.user.id } })).toBe(5);
    const seen: string[] = []; let cursor: string | undefined; let pages = 0;
    do {
      const r = await request(app).get(`${API}/notifications`).query({ limit: 2, ...(cursor ? { cursor } : {}) }).set(auth(u.accessToken));
      seen.push(...listOf(r.body).map((n) => n.id)); cursor = r.body.nextCursor ?? undefined; pages++;
      expect(pages).toBeLessThan(10);
    } while (cursor);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });
});

describe('Notifications: preferences, push, email', () => {
  it('push off ⇒ in-app row still created but no push; push on ⇒ pushed in the user language', async () => {
    const u = await mkUser();
    await db.user.update({ where: { id: u.user.id }, data: { notifPrefs: { messages: { push: false } }, language: 'EN' } as never });
    await notify(u.user.id, 'new_message', { senderName: 'Sara', preview: 'hello' }, { dedupeKey: 'off' });
    expect(await notifCount(u.user.id, 'new_message')).toBe(1);
    expect(vi.mocked(sendPush)).not.toHaveBeenCalled();
    await db.user.update({ where: { id: u.user.id }, data: { notifPrefs: { messages: { push: true } } } as never });
    await notify(u.user.id, 'new_message', { senderName: 'Sara', preview: 'hello' }, { dedupeKey: 'on' });
    await waitFor(async () => (vi.mocked(sendPush).mock.calls.length === 1 ? true : null));
    const [uid, payload] = vi.mocked(sendPush).mock.calls[0] as any[];
    expect(uid).toBe(u.user.id);
    expect(payload.title).toMatch(/[A-Za-z]/);
    expect(JSON.stringify(payload)).not.toContain(PHONE_DIGITS);
  });

  it('account notifications email by default; email can be turned off per category', async () => {
    const u = await mkUser();
    await notify(u.user.id, 'account_verified', {}, { dedupeKey: 'acc1' });
    await waitFor(async () => (vi.mocked(sendEmail).mock.calls.length >= 1 ? true : null));
    expect(vi.mocked(sendEmail).mock.calls[0][0]).toBe(u.email);
    vi.mocked(sendEmail).mockClear();
    await db.user.update({ where: { id: u.user.id }, data: { notifPrefs: { account: { email: false } } } as never });
    await notify(u.user.id, 'account_verified', {}, { dedupeKey: 'acc2' });
    await settle(400);
    expect(vi.mocked(sendEmail)).not.toHaveBeenCalled();
  });

  it('PATCH /me/notification-preferences accepts known categories with booleans only', async () => {
    const u = await mkUser();
    const patch = (b: unknown) => request(app).patch(`${API}/me/notification-preferences`).set(auth(u.accessToken)).send(b as any);
    expect((await patch({ messages: { push: false } })).status).toBe(200);
    expect((await patch({ madeUpCategory: { push: false } })).status).toBe(400);
    expect((await patch({ messages: { push: 'nope' } })).status).toBe(400);
    expect((await patch({ messages: { sms: true } })).status).toBe(400);
    const got = await request(app).get(`${API}/me/notification-preferences`).set(auth(u.accessToken));
    expect(JSON.stringify(got.body)).toContain('messages');
    expect(JSON.stringify(got.body)).not.toContain('madeUpCategory');
  });
});

describe('Notifications: listing hooks and cron jobs', () => {
  it('publishing notifies the owner once (listing_published)', async () => {
    const s = await mkUser();
    const l = await mk(s.accessToken);
    await waitNotif(s.user.id, 'listing_published');
    await onListingActivated(l.id);
    await settle(300);
    expect(await notifCount(s.user.id, 'listing_published')).toBe(1);
  });

  it('expiry reminders: 7-day and 1-day, each sent once, flags set', async () => {
    const s = await mkUser();
    const l7 = await mk(s.accessToken, { title: 'Reminder seven day listing' });
    const l1 = await mk(s.accessToken, { title: 'Reminder one day listing' });
    const far = await mk(s.accessToken, { title: 'Reminder far future listing' });
    await settle(300);
    await db.listing.update({ where: { id: l7.id }, data: { expiresAt: new Date(Date.now() + 3 * 86400000) } });
    await db.listing.update({ where: { id: l1.id }, data: { expiresAt: new Date(Date.now() + 12 * 3600000) } });
    await runExpiryReminders();
    await runExpiryReminders();
    expect(await db.notification.count({ where: { userId: s.user.id, type: 'listing_expiring' } })).toBe(2);
    expect((await db.listing.findUnique({ where: { id: l7.id } }))!.reminded7).toBe(true);
    expect((await db.listing.findUnique({ where: { id: l1.id } }))!.reminded1).toBe(true);
    const f = (await db.listing.findUnique({ where: { id: far.id } }))!;
    expect([f.reminded7, f.reminded1]).toEqual([false, false]);
  });

  it('response-rate job: replied-within-24h share and average first-reply minutes', async () => {
    const seller = await mkUser(); const b1 = await mkUser(); const b2 = await mkUser();
    const l = await mk(seller.accessToken);
    const created = new Date(Date.now() - 2 * 86400000);
    const t1 = await db.chatThread.create({ data: { listingId: l.id, buyerId: b1.user.id, sellerId: seller.user.id, createdAt: created } });
    const t2 = await db.chatThread.create({ data: { listingId: l.id, buyerId: b2.user.id, sellerId: seller.user.id, createdAt: created } });
    for (const t of [t1, t2]) await db.chatMessage.create({ data: { threadId: t.id, senderId: t.buyerId, body: 'hi', idempotencyKey: `b-${t.id}`, sentAt: created } });
    await db.chatMessage.create({ data: { threadId: t1.id, senderId: seller.user.id, body: 'hello', idempotencyKey: `s-${t1.id}`, sentAt: new Date(created.getTime() + 60 * 60000) } });
    await runResponseRateJob();
    const u = (await db.user.findUnique({ where: { id: seller.user.id } }))!;
    expect(u.responseRate).toBeCloseTo(0.5, 2);
    expect(u.avgResponseMin!).toBeGreaterThanOrEqual(55);
    expect(u.avgResponseMin!).toBeLessThanOrEqual(65);
  });
});