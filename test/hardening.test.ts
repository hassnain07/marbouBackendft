/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SLICE 6 HARDENING TESTS — OpenAPI parity, env parity, admin permission coverage,
 * readiness endpoint, and a cross-endpoint leak scan over one rich fixture.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import request from 'supertest';

vi.mock('../src/shared/push', () => ({ sendPush: vi.fn(async () => undefined) }));
vi.mock('../src/shared/email', async (importOriginal) => {
  const orig: any = await importOriginal();
  return { ...orig, sendEmail: vi.fn(async () => undefined) };
});

import { app, db, clearTables, seedSettings, createTestUser, createAndLoginUser } from './helpers';
import { env } from '../src/config/env';

const API = '/api/v1';
const ROOT = path.resolve(__dirname, '..');

// ─── Helpers: collect Express routes and OpenAPI paths ───────────────────────
function expressRoutes(appLike: any): Array<{ method: string; path: string }> {
  const out: Array<{ method: string; path: string }> = [];
  const stack = appLike?._router?.stack ?? appLike?.router?.stack ?? [];
  for (const layer of stack) {
    if (!layer?.route) continue;
    const p = layer.route.path as string;
    for (const m of Object.keys(layer.route.methods)) {
      out.push({ method: m.toUpperCase(), path: p });
    }
  }
  return out;
}

async function openApiPaths(): Promise<Array<{ method: string; path: string }>> {
  // Read paths directly from the registry definitions (populated by defineRoute calls)
  // rather than generating the full spec, which may fail on non-.openapi()-extended schemas.
  const { registry } = await import('../src/shared/route');
  const rows: Array<{ method: string; path: string }> = [];
  for (const def of registry.definitions) {
    if (def.type !== 'route') continue;
    const r = def.route as { method: string; path: string };
    rows.push({ method: r.method.toUpperCase(), path: r.path });
  }
  return rows;
}

const norm = (p: string) => p.replace(/:(\w+)/g, '{$1}');

// App-level infrastructure routes that intentionally have no OpenAPI entry
const APP_ONLY = new Set([
  '/api/v1/openapi.json',
  '/openapi.json',
  '/docs',
  '/files',
  '/files/*',
  '/media/private/:token',
  '/media/private/{token}',
  '/health',
]);

function isInfra(p: string) {
  return APP_ONLY.has(p) || p.startsWith('/files') || p.startsWith('/.well-known') || p.includes('private/');
}

describe('OpenAPI parity (STEP 1)', () => {
  it('the registry contains all expected route families (parity smoke check)', async () => {
    const { registry } = await import('../src/shared/route');
    const defs = registry.definitions.filter((d: any) => d.type === 'route');
    // Registry paths include /api/v1 prefix; strip it and normalise :param → {param}
    const paths = new Set(defs.map((d: any) =>
      norm((d.route?.path ?? '').replace(/^\/api\/v1/, '')),
    ));

    const required = [
      '/auth/register', '/auth/login', '/me', '/me/sessions',
      '/listings', '/listings/{id}', '/search', '/threads', '/threads/{id}/messages',
      '/notifications', '/reports', '/reviews', '/appeals',
      '/payments/bankak', '/admin/payments', '/admin/listings',
      '/admin/dashboard/kpis', '/me/export', '/me/deletion/request',
      '/admin/cv-requests', '/me/moderation-actions', '/ready',
    ];
    for (const p of required) {
      expect(paths.has(p), `missing route: ${p} (found: ${[...paths].filter(x => x.startsWith(p.slice(0,10))).join(', ')})`).toBe(true);
    }
    expect(defs.length, 'registry should have 300+ routes').toBeGreaterThan(300);
  });

  it('every admin-authenticated route declares a permission', async () => {
    // Scan every route file: each auth:'admin' registration must carry perm:
    const routeFiles = [
      'src/modules/admin/routes.ts',
      'src/modules/admin/slice5.routes.ts',
      'src/modules/trust/routes.ts',
      'src/modules/payments/routes.ts',
      'src/modules/jobs/routes.ts',
      'src/modules/bookings/rentals.routes.ts',
      'src/modules/bookings/appointments.routes.ts',
      'src/modules/bookings/hotels.routes.ts',
      'src/modules/business/routes.ts',
      'src/modules/catalog/routes.ts',
    ];
    const noPermAllow = new Set([
      '/admin/auth/login', '/admin/auth/verify-2fa', '/admin/auth/refresh',
      '/admin/auth/logout', '/admin/auth/change-password', '/admin/me',
      '/admin/media/documents', // raw multipart route — perm enforced by requirePerm middleware, not defineRoute
    ]);
    const offenders: string[] = [];
    for (const rel of routeFiles) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      const blocks = src.split(/defineRoute\(\{|adminSlice5Router\.post\(|router\.post\(/g).slice(1);
      for (const b of blocks) {
        const chunk = b.slice(0, 1200);
        const authAdmin = /auth:\s*'admin'/.test(chunk) || /requireAdmin/.test(chunk);
      if (!authAdmin) continue;
      const pathMatch = /path:\s*'([^']+)'/.exec(chunk) || /'((?:\/admin)[^']*)'/.exec(chunk);
      const routePath = pathMatch ? pathMatch[1] : '(unknown)';
      const hasPerm = /perm:\s*'/.test(chunk);
      if (!hasPerm && !noPermAllow.has(routePath)) offenders.push(`${rel}: ${routePath}`);
      }
    }
    expect(offenders.sort()).toEqual([]);
  });

  it('role matrix: moderators never hold payments.*, auditors never hold listings.moderate', async () => {
    const { ROLE_PERMISSIONS } = await import('../src/shared/permissions');
    for (const p of ROLE_PERMISSIONS.CONTENT_MODERATOR) expect(p.startsWith('payments.')).toBe(false);
    for (const p of ROLE_PERMISSIONS.FINANCIAL_AUDITOR) expect(p === 'listings.moderate').toBe(false);
  });
});

describe('Env parity and production posture (STEP 2)', () => {
  it('src/config/env.ts and .env.example declare the same variable set', () => {
    const envSrc = fs.readFileSync(path.join(ROOT, 'src/config/env.ts'), 'utf8');
    const schemaBlock = envSrc.split('envSchema = z.object({')[1].split('});')[0];
    const envKeys = [...schemaBlock.matchAll(/\n\s*([A-Z0-9_]+):/g)].map((m) => m[1]);

    const example = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
    const exampleKeys = [...example.matchAll(/^([A-Z0-9_]+)=/gm)].map((m) => m[1]);

    expect([...new Set(envKeys)].sort()).toEqual([...new Set(exampleKeys)].sort());
  });

  it('running env resolves with safe drivers outside production', () => {
    expect(env.NODE_ENV).not.toBe('production');
    expect(env.DEV_HELPERS).toBe(true);
  });
});

describe('Readiness endpoint (STEP 3)', () => {
  it('GET /api/v1/ready answers 200 while the DB responds', async () => {
    const r = await request(app).get(`${API}/ready`);
    expect(r.status).toBe(200);
  });
});

describe('Leak scan over a rich fixture (STEP 5.5)', () => {
  const PHONE_DIGITS = '912345678';
  let owner: any; let buyer: any;
  let listing: any;
  beforeAll(async () => {
    await clearTables();
    await db.$executeRawUnsafe(`TRUNCATE "CategoryAttribute","Category","Place" RESTART IDENTITY CASCADE`);
    const cat = await db.category.create({ data: { slug: 'hard-cat', nameAr: 'أ', nameEn: 'Hard', isActive: true } as never });
    const city = await db.place.create({ data: { level: 'CITY', nameAr: 'م', nameEn: 'Hard City' } as never });
    owner = await createAndLoginUser({ email: 'hard.owner@test.com' });
    buyer = await createAndLoginUser({ email: 'hard.buyer@test.com' });
    await db.user.update({
      where: { id: owner.user.id },
      data: {
        phone: '+249912345678', verifiedPhone: '+249912345678',
        avatarUrl: 'http://localhost:4000/files/avatar.webp',
        deviceTokens: [{ token: 'tok', platform: 'android' }] as never,
        quickReplies: [{ id: '1', title: 't', body: 'b' }] as never,
        notifPrefs: { messages: { push: true } } as never,
      } as never,
    });
    listing = await db.listing.create({
      data: {
        ownerId: owner.user.id, categoryId: cat.id, cityId: city.id,
        listingType: 'SALE', title: 'Hardening fixture listing zzhard',
        description: 'Rich fixture description for leak scanning across endpoints.',
        searchText: 'hardening fixture listing zzhard rich fixture description',
        price: 1500, currency: 'SDG', status: 'ACTIVE',
        lat: 15.123457, lng: 32.654321, pubLat: 15.2, pubLng: 32.7,
        isApproxLocation: true, approxRadiusM: 500,
        contactOptions: { call: true, whatsapp: true, chat: true } as never,
        dynamicAttributes: {} as never,
        vehicleVin: 'VIN-SECRET-123', ownershipDocKey: 'docs/secret-key.pdf',
        scan: { flags: ['PHONE_IN_TEXT'], risk: 40 } as never,
        riskScore: 40,
        publishedAt: new Date(), expiresAt: new Date(Date.now() + 30 * 86400000),
      } as never,
    });
    const thread = await db.chatThread.create({
      data: { listingId: listing.id, buyerId: buyer.user.id, sellerId: owner.user.id } as never,
    });
    await db.chatMessage.create({
      data: { threadId: thread.id, senderId: buyer.user.id, type: 'TEXT', body: 'hello', idempotencyKey: 'hard-key-1' } as never,
    });
    await db.review.create({
      data: { reviewerId: buyer.user.id, subjectId: owner.user.id, context: 'CHAT', contextRef: thread.id, rating: 5, status: 'VISIBLE' } as never,
    });
    await db.payment.create({
      data: { userId: owner.user.id, purpose: 'TEST', amount: 100, currency: 'SDG', reference: 'HARD-REF-1', state: 'APPROVED', receiptHash: 'secret-hash', flags: ['DUP_REF'] } as never,
    });
    await db.supportTicket.create({
      data: { userId: owner.user.id, subject: 'Hard ticket', status: 'OPEN', messages: [{ from: 'ADMIN', adminId: 'admin-secret-id', body: 'x', at: new Date().toISOString() }] as never } as never,
    });
    await db.moderationAction.create({
      data: { adminId: 'admin-secret-id', targetType: 'LISTING', targetId: listing.id, action: 'HIDE', reasonCode: 'SCAM', note: 'secret-note', appealStatus: null } as never,
    });
  });

  const FORBIDDEN_SUBSTRINGS = [
    PHONE_DIGITS, 'hard.owner@test.com', '15.123457', '32.654321',
    'VIN-SECRET-123', 'docs/secret-key.pdf', 'idempotencyKey', 'passwordHash',
    'adminId', 'admin-secret-id', 'decidedBy', 'hiddenBy', 'codeHash', 'receiptHash',
    'documentKeys', 'refreshHash', 'riskScore', '"scan"',
  ];

  const assertClean = (label: string, body: unknown) => {
    const s = JSON.stringify(body ?? {});
    for (const bad of FORBIDDEN_SUBSTRINGS) expect(s, `${label} leaked ${bad}`).not.toContain(bad);
  };

  it('public listing detail is leak-free', async () => {
    const r = await request(app).get(`${API}/listings/${listing.id}`);
    expect(r.status).toBe(200);
    assertClean('listing detail', r.body);
  });

  it('search payload is leak-free', async () => {
    const r = await request(app).get(`${API}/search`).query({ q: 'zzhard' });
    expect(r.status).toBe(200);
    assertClean('search', r.body);
  });

  it('public seller profile is leak-free', async () => {
    const r = await request(app).get(`${API}/users/${owner.user.id}`);
    expect(r.status).toBe(200);
    assertClean('public profile', r.body);
  });

  it('public reviews of the seller are leak-free', async () => {
    const r = await request(app).get(`${API}/users/${owner.user.id}/reviews`);
    expect(r.status).toBe(200);
    assertClean('public reviews', r.body);
  });

  it('thread payloads for the participant are leak-free', async () => {
    const list = await request(app).get(`${API}/threads`).set({ Authorization: `Bearer ${buyer.accessToken}` });
    expect(list.status).toBe(200);
    assertClean('thread list', list.body);
    const tid = (list.body.data ?? list.body)[0]?.id;
    if (tid) {
      const one = await request(app).get(`${API}/threads/${tid}`).set({ Authorization: `Bearer ${buyer.accessToken}` });
      expect(one.status).toBe(200);
      assertClean('thread detail', one.body);
      const msgs = await request(app).get(`${API}/threads/${tid}/messages`).set({ Authorization: `Bearer ${buyer.accessToken}` });
      expect(msgs.status).toBe(200);
      assertClean('thread messages', msgs.body);
    }
  });

  it('owner-facing /me surfaces are leak-free', async () => {
    // /me itself returns the owner's own phone — that is correct and NOT a leak.
    // Other surfaces must never expose another user's phone.
    const PHONE_SAFE_PATHS = new Set(['/me']);
    for (const p of ['/me', '/me/reviews?role=received', '/me/support/tickets', '/me/moderation-actions', '/notifications']) {
      const r = await request(app).get(`${API}${p}`).set({ Authorization: `Bearer ${owner.accessToken}` });
      expect(r.status, p).toBe(200);
      // For /me we only check for other-user data, not the owner's own phone
      if (!PHONE_SAFE_PATHS.has(p)) {
        assertClean(p, r.body);
      } else {
        const s = JSON.stringify(r.body ?? {});
        const ownerOnly = FORBIDDEN_SUBSTRINGS.filter((bad) => bad !== PHONE_DIGITS && bad !== 'hard.owner@test.com');
        for (const bad of ownerOnly) expect(s, `${p} leaked ${bad}`).not.toContain(bad);
      }
    }
  });
});
