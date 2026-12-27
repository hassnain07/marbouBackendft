import { Router, type Request, type Response } from 'express';
import { db } from '../../shared/db';
import { env } from '../../config/env';
import { registry } from '../../shared/route';

// ─── OpenAPI registrations for the raw-mounted SEO routes ─────────────────────
for (const p of [
  '/public/listings/{id}/meta',
  '/robots.txt',
  '/sitemap.xml',
  '/sitemap-listings-{n}.xml',
  '/sitemap-categories.xml',
  '/sitemap-business.xml',
  '/sitemap-jobs.xml',
]) {
  try {
    registry.registerPath({
      method: 'get',
      path: p,
      summary: 'SEO surface',
      tags: ['SEO'],
      responses: { 200: { description: 'Success' }, 404: { description: 'Not found' } },
    });
  } catch { /* duplicate registration is fine */ }
}

export const seoRouter = Router();

// ─── Listing meta ─────────────────────────────────────────────────────────────

seoRouter.get('/public/listings/:id/meta', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    // Explicit resolution rules — never parseInt arbitrary strings:
    //   ^MARBOU-\d+$  -> lookup by publicSeq
    //   UUID          -> lookup by id
    //   anything else -> 404 without querying
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const marbouMatch = /^MARBOU-(\d+)$/.exec(id);
    let whereClause: Record<string, unknown> | null = null;
    if (marbouMatch) {
      whereClause = { publicSeq: parseInt(marbouMatch[1], 10), status: 'ACTIVE' as const, deletedAt: null };
    } else if (UUID_RE.test(id)) {
      whereClause = { id, status: 'ACTIVE' as const, deletedAt: null };
    } else {
      return res.status(404).json({ error: { code: 'NOT_FOUND' } });
    }
    const listing = await db.listing.findFirst({
      where: whereClause as never,
      include: { media: { where: { isCover: true }, take: 1 }, category: true },
    });
    if (!listing) return res.status(404).json({ error: { code: 'NOT_FOUND' } });

    const readableId = `MARBOU-${String(listing.publicSeq).padStart(5, '0')}`;
    const canonical = `${env.PUBLIC_WEB_URL}/listing/${readableId}`;
    const image = listing.media[0]?.url ?? null;

    // Never expose exact coords for approx listings
    const lat = listing.isApproxLocation ? listing.pubLat : listing.lat;
    const lng = listing.isApproxLocation ? listing.pubLng : listing.lng;

    let jsonLd: Record<string, unknown> = {
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: listing.title,
      description: listing.description,
      url: canonical,
      ...(image ? { image } : {}),
      ...(listing.price ? { offers: { '@type': 'Offer', price: listing.price, priceCurrency: listing.currency } } : {}),
    };

    if (listing.listingType === 'JOB') {
      jsonLd = { ...jsonLd, '@type': 'JobPosting', title: listing.title, description: listing.description, datePosted: listing.publishedAt?.toISOString() };
    } else if (listing.category.slug.includes('real-estate') || listing.category.slug.includes('property')) {
      jsonLd = { ...jsonLd, '@type': 'RealEstateListing' };
    }

    return res.json({
      title: listing.title,
      description: listing.description.slice(0, 160),
      image,
      canonical,
      alternates: { ar: `${canonical}?lang=ar`, en: `${canonical}?lang=en` },
      jsonLd,
    });
  } catch (e) {
    return res.status(500).json({ error: { code: 'INTERNAL_ERROR' } });
  }
});

// ─── Robots.txt ───────────────────────────────────────────────────────────────

seoRouter.get('/robots.txt', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/plain');
  res.send([
    'User-agent: *',
    'Disallow: /admin',
    'Disallow: /api',
    '',
    `Sitemap: ${env.PUBLIC_WEB_URL}/sitemap.xml`,
  ].join('\n'));
});

// ─── Sitemap index ────────────────────────────────────────────────────────────

const SITEMAP_CACHE = new Map<string, { data: string; expiresAt: number }>();

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

seoRouter.get('/sitemap.xml', async (_req: Request, res: Response) => {
  const cached = SITEMAP_CACHE.get('index');
  if (cached && cached.expiresAt > Date.now()) {
    res.setHeader('Content-Type', 'application/xml');
    return res.send(cached.data);
  }
  const count = await db.listing.count({ where: { status: 'ACTIVE', deletedAt: null } });
  const pages = Math.ceil(count / 45000) || 1;
  const urls = Array.from({ length: pages }, (_, i) =>
    `<sitemap><loc>${xmlEscape(`${env.PUBLIC_WEB_URL}/sitemap-listings-${i + 1}.xml`)}</loc></sitemap>`,
  );
  urls.push(`<sitemap><loc>${xmlEscape(`${env.PUBLIC_WEB_URL}/sitemap-categories.xml`)}</loc></sitemap>`);
  urls.push(`<sitemap><loc>${xmlEscape(`${env.PUBLIC_WEB_URL}/sitemap-business.xml`)}</loc></sitemap>`);
  urls.push(`<sitemap><loc>${xmlEscape(`${env.PUBLIC_WEB_URL}/sitemap-jobs.xml`)}</loc></sitemap>`);
  const xml = `<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join('')}</sitemapindex>`;
  SITEMAP_CACHE.set('index', { data: xml, expiresAt: Date.now() + 3600000 });
  res.setHeader('Content-Type', 'application/xml');
  return res.send(xml);
});

seoRouter.get('/sitemap-listings-:n.xml', async (req: Request, res: Response) => {
  const n = parseInt(req.params.n, 10) || 1;
  const cacheKey = `listings-${n}`;
  const cached = SITEMAP_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    res.setHeader('Content-Type', 'application/xml');
    return res.send(cached.data);
  }
  const listings = await db.listing.findMany({
    where: { status: 'ACTIVE', deletedAt: null },
    select: { publicSeq: true, updatedAt: true },
    skip: (n - 1) * 45000,
    take: 45000,
    orderBy: { publicSeq: 'asc' },
  });
  const urls = listings.map((l) =>
    `<url><loc>${xmlEscape(`${env.PUBLIC_WEB_URL}/listing/MARBOU-${String(l.publicSeq).padStart(5, '0')}`)}</loc><lastmod>${l.updatedAt.toISOString().slice(0, 10)}</lastmod></url>`,
  );
  const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join('')}</urlset>`;
  SITEMAP_CACHE.set(cacheKey, { data: xml, expiresAt: Date.now() + 3600000 });
  res.setHeader('Content-Type', 'application/xml');
  return res.send(xml);
});

seoRouter.get('/sitemap-categories.xml', async (_req: Request, res: Response) => {
  const cats = await db.category.findMany({ where: { isActive: true, isArchived: false }, select: { slug: true, updatedAt: true } });
  const urls = cats.map((c) => `<url><loc>${xmlEscape(`${env.PUBLIC_WEB_URL}/category/${c.slug}`)}</loc></url>`);
  const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join('')}</urlset>`;
  res.setHeader('Content-Type', 'application/xml');
  res.send(xml);
});

seoRouter.get('/sitemap-business.xml', async (_req: Request, res: Response) => {
  const businesses = await db.businessProfile.findMany({ select: { slug: true } });
  const urls = businesses.map((b) => `<url><loc>${xmlEscape(`${env.PUBLIC_WEB_URL}/business/${b.slug}`)}</loc></url>`);
  const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join('')}</urlset>`;
  res.setHeader('Content-Type', 'application/xml');
  res.send(xml);
});

seoRouter.get('/sitemap-jobs.xml', async (_req: Request, res: Response) => {
  const jobs = await db.listing.findMany({
    where: { listingType: 'JOB', status: 'ACTIVE', deletedAt: null },
    select: { publicSeq: true, updatedAt: true },
    take: 45000,
  });
  const urls = jobs.map((l) => `<url><loc>${xmlEscape(`${env.PUBLIC_WEB_URL}/listing/MARBOU-${String(l.publicSeq).padStart(5, '0')}`)}</loc></url>`);
  const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join('')}</urlset>`;
  res.setHeader('Content-Type', 'application/xml');
  res.send(xml);
});

// ─── Well-known ───────────────────────────────────────────────────────────────

seoRouter.get('/.well-known/apple-app-site-association', (_req: Request, res: Response) => {
  const appId = process.env.LINKS_IOS_APP_ID;
  if (!appId) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  res.json({
    applinks: { apps: [], details: [{ appID: appId, paths: ['*'] }] },
    webcredentials: { apps: [appId] },
  });
});

seoRouter.get('/.well-known/assetlinks.json', (_req: Request, res: Response) => {
  const sha256 = process.env.LINKS_ANDROID_SHA256;
  const pkg = process.env.LINKS_ANDROID_PACKAGE;
  if (!sha256 || !pkg) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  res.json([{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: { namespace: 'android_app', package_name: pkg, sha256_cert_fingerprints: [sha256] },
  }]);
});
