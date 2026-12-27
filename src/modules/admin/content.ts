import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { audit } from '../../shared/audit';
import { settings } from '../../shared/settings';
import { paginate, decodeCursor } from '../../shared/pagination';

// ─── Content blocks ───────────────────────────────────────────────────────────

export async function createContent(adminId: string, input: {
  type: string; slug: string; titleAr: string; titleEn: string;
  bodyAr?: string; bodyEn?: string; data?: Record<string, unknown>;
  startsAt?: string; endsAt?: string; order?: number; published?: boolean;
}) {
  const block = await db.contentBlock.create({
    data: {
      type: input.type, slug: input.slug, titleAr: input.titleAr, titleEn: input.titleEn,
      bodyAr: input.bodyAr, bodyEn: input.bodyEn, data: (input.data ?? {}) as never,
      startsAt: input.startsAt ? new Date(input.startsAt) : null,
      endsAt: input.endsAt ? new Date(input.endsAt) : null,
      order: input.order ?? 0, published: input.published ?? false,
    },
  });
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'CONTENT_CREATED', entity: 'ContentBlock', entityId: block.id, after: { type: input.type, slug: input.slug } });
  clearPublicContentCache();
  return block;
}

export async function updateContent(id: string, adminId: string, input: Record<string, unknown>) {
  const block = await db.contentBlock.findUnique({ where: { id } });
  if (!block) throw E.notFound();
  const updated = await db.contentBlock.update({ where: { id }, data: input as never });
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'CONTENT_UPDATED', entity: 'ContentBlock', entityId: id });
  clearPublicContentCache();
  return updated;
}

export async function deleteContent(id: string, adminId: string) {
  const block = await db.contentBlock.findUnique({ where: { id } });
  if (!block) throw E.notFound();
  await db.contentBlock.delete({ where: { id } });
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'CONTENT_DELETED', entity: 'ContentBlock', entityId: id });
  clearPublicContentCache();
  return { ok: true };
}

export async function listContent(type?: string, slug?: string) {
  const where: Record<string, unknown> = {};
  if (type) where.type = type;
  if (slug) where.slug = slug;
  return db.contentBlock.findMany({ where: where as never, orderBy: { order: 'asc' } });
}

/** Invalidate the 60 s public-content cache — admin changes must be visible immediately. */
export function clearPublicContentCache(): void {
  contentCache.clear();
}

// Cache for public content (60s)
const contentCache = new Map<string, { data: unknown; expiresAt: number }>();

export async function getPublicContent(type: string, slug?: string, placement?: string, lang?: string): Promise<unknown> {
  const cacheKey = `${type}:${slug ?? ''}:${placement ?? ''}:${lang ?? ''}`;
  const cached = contentCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  const now = new Date();
  const where: Record<string, unknown> = {
    type,
    published: true,
    OR: [{ startsAt: null }, { startsAt: { lte: now } }],
    AND: [{ OR: [{ endsAt: null }, { endsAt: { gte: now } }] }],
  };
  if (slug) where.slug = slug;

  const blocks = await db.contentBlock.findMany({ where: where as never, orderBy: { order: 'asc' } });

  let result: unknown = blocks;
  if (slug) {
    result = blocks[0] ?? null;
    if (!result) throw E.notFound();
  } else if (placement || lang) {
    result = blocks.filter((b) => {
      const data = b.data as Record<string, unknown>;
      if (placement && data.placement && data.placement !== placement) return false;
      if (lang) {
        const langs = data.languages as string[] | undefined;
        if (langs && langs.length > 0 && !langs.includes(lang)) return false;
      }
      return true;
    });
  }

  contentCache.set(cacheKey, { data: result, expiresAt: Date.now() + 60000 });
  return result;
}

// ─── Legal ────────────────────────────────────────────────────────────────────

export async function createLegalVersion(adminId: string, input: {
  type: string; titleAr: string; titleEn: string; bodyAr: string; bodyEn: string;
  effectiveAt: string; requiresAcceptance?: boolean;
}) {
  const latest = await db.legalDocumentVersion.findFirst({
    where: { type: input.type },
    orderBy: { version: 'desc' },
    select: { version: true },
  });
  const version = (latest?.version ?? 0) + 1;
  const doc = await db.legalDocumentVersion.create({
    data: { ...input, version, effectiveAt: new Date(input.effectiveAt), requiresAcceptance: input.requiresAcceptance ?? false, createdBy: adminId },
  });
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'LEGAL_CREATED', entity: 'LegalDocumentVersion', entityId: doc.id, after: { type: input.type, version } });
  return doc;
}

export async function listLegalVersions() {
  return db.legalDocumentVersion.findMany({ orderBy: [{ type: 'asc' }, { version: 'desc' }] });
}

export async function getLatestLegal(type: string) {
  const now = new Date();
  const doc = await db.legalDocumentVersion.findFirst({
    where: { type, effectiveAt: { lte: now } },
    orderBy: { version: 'desc' },
  });
  if (!doc) throw E.notFound();
  return doc;
}

export async function acceptLegal(userId: string, type: string) {
  const doc = await getLatestLegal(type);
  await db.legalAcceptance.upsert({
    where: { userId_documentId: { userId, documentId: doc.id } },
    create: { userId, documentId: doc.id },
    update: {},
  });
  return { ok: true };
}

export async function getPendingLegal(userId: string) {
  const now = new Date();
  const docs = await db.legalDocumentVersion.findMany({
    where: { requiresAcceptance: true, effectiveAt: { lte: now } },
    orderBy: [{ type: 'asc' }, { version: 'desc' }],
  });

  // Get latest per type
  const latestByType = new Map<string, typeof docs[0]>();
  for (const d of docs) {
    if (!latestByType.has(d.type)) latestByType.set(d.type, d);
  }

  const pending = [];
  for (const [, doc] of latestByType) {
    const accepted = await db.legalAcceptance.findUnique({
      where: { userId_documentId: { userId, documentId: doc.id } },
    });
    if (!accepted) pending.push({ type: doc.type, version: doc.version, documentId: doc.id });
  }
  return pending;
}

// ─── Translations ─────────────────────────────────────────────────────────────

export async function upsertTranslations(adminId: string, items: Array<{ key: string; ar: string; en: string }>) {
  if (items.length > 200) throw E.badRequest('VALIDATION_ERROR');
  for (const item of items) {
    await db.translation.upsert({
      where: { key_lang: { key: item.key, lang: 'ar' } },
      create: { key: item.key, lang: 'ar', value: item.ar },
      update: { value: item.ar },
    });
    await db.translation.upsert({
      where: { key_lang: { key: item.key, lang: 'en' } },
      create: { key: item.key, lang: 'en', value: item.en },
      update: { value: item.en },
    });
  }
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'TRANSLATIONS_UPDATED', entity: 'Translation', entityId: 'bulk', after: { count: items.length } });
  return { updated: items.length };
}

export async function getMissingTranslations() {
  const keys = await db.translation.groupBy({ by: ['key'] });
  const missing = [];
  for (const { key } of keys) {
    const ar = await db.translation.findUnique({ where: { key_lang: { key, lang: 'ar' } } });
    const en = await db.translation.findUnique({ where: { key_lang: { key, lang: 'en' } } });
    if (!ar?.value || !en?.value) missing.push({ key, ar: ar?.value ?? '', en: en?.value ?? '' });
  }
  return missing;
}

// ─── Exchange rates ───────────────────────────────────────────────────────────

export async function createExchangeRate(adminId: string, input: { base: string; quote: string; rate: number }) {
  if (input.rate <= 0) throw E.badRequest('VALIDATION_ERROR');
  if (input.base === input.quote) throw E.badRequest('VALIDATION_ERROR');
  const rate = await db.exchangeRate.create({ data: { base: input.base, quote: input.quote, rate: input.rate, setBy: adminId } });
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'FX_RATE_SET', entity: 'ExchangeRate', entityId: rate.id, after: { base: input.base, quote: input.quote, rate: input.rate } });
  return rate;
}

export async function getExchangeRate(base: string, quote: string) {
  const staleHours = await settings.get<number>('fx.staleHours', 72);
  const staleSuppressDays = await settings.get<number>('fx.staleSuppressDays', 7);
  const rate = await db.exchangeRate.findFirst({
    where: { base, quote },
    orderBy: { effectiveFrom: 'desc' },
  });
  if (!rate) return { base, quote, rate: null, stale: false, suppressed: false };
  const ageHours = (Date.now() - rate.effectiveFrom.getTime()) / 3600000;
  const stale = ageHours > staleHours;
  const suppressed = ageHours > staleSuppressDays * 24;
  // Suppressed rates expose no rate value at all (key omitted, not null)
  return {
    base, quote,
    ...(suppressed ? {} : { rate: rate.rate }),
    stale, suppressed,
    effectiveFrom: rate.effectiveFrom,
  };
}

export async function listExchangeRates() {
  return db.exchangeRate.findMany({ orderBy: [{ base: 'asc' }, { effectiveFrom: 'desc' }] });
}

// ─── Geo CRUD ─────────────────────────────────────────────────────────────────

export async function createPlace(adminId: string, input: {
  level: string; nameAr: string; nameEn: string; parentId?: string; countryCode?: string;
}) {
  if (input.level === 'CITY' && !input.parentId) throw E.badRequest('VALIDATION_ERROR');
  if (input.level === 'NEIGHBORHOOD' && !input.parentId) throw E.badRequest('VALIDATION_ERROR');
  if (input.parentId) {
    const parent = await db.place.findUnique({ where: { id: input.parentId } });
    if (!parent) throw E.notFound();
    // City must have a STATE parent; neighborhood must have a CITY parent
    if (input.level === 'CITY' && parent.level !== 'STATE') throw E.badRequest('VALIDATION_ERROR');
    if (input.level === 'NEIGHBORHOOD' && parent.level !== 'CITY') throw E.badRequest('VALIDATION_ERROR');
  }
  const place = await db.place.create({
    data: { level: input.level as never, nameAr: input.nameAr, nameEn: input.nameEn, parentId: input.parentId, countryCode: input.countryCode ?? 'SD' },
  });
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'PLACE_CREATED', entity: 'Place', entityId: place.id, after: { level: input.level, nameEn: input.nameEn } });
  return place;
}

export async function updatePlace(id: string, adminId: string, input: { nameAr?: string; nameEn?: string; isActive?: boolean }) {
  const place = await db.place.findUnique({ where: { id } });
  if (!place) throw E.notFound();
  const updated = await db.place.update({ where: { id }, data: input });
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'PLACE_UPDATED', entity: 'Place', entityId: id });
  return updated;
}

export async function deletePlace(id: string, adminId: string) {
  const inUse = await db.listing.count({ where: { OR: [{ cityId: id }, { neighborhoodId: id }] } });
  if (inUse > 0) throw E.conflict('PLACE_IN_USE');
  const hasChildren = await db.place.count({ where: { parentId: id } });
  if (hasChildren > 0) throw E.conflict('PLACE_IN_USE');
  await db.place.delete({ where: { id } });
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'PLACE_DELETED', entity: 'Place', entityId: id });
  return { ok: true };
}

export async function listPlaces(level?: string, parentId?: string) {
  const where: Record<string, unknown> = {};
  if (level) where.level = level;
  if (parentId) where.parentId = parentId;
  return db.place.findMany({ where: where as never, orderBy: { displayOrder: 'asc' } });
}

// ─── Settings history ─────────────────────────────────────────────────────────

export async function getSettingsHistory(key: string, cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const logs = await db.auditLog.findMany({
    where: { entity: 'Setting', entityId: key },
    orderBy: { id: 'desc' },
    skip: offset,
    take: limit + 1,
  });
  const items = logs.map((l) => ({ ...l, id: l.id.toString() }));
  return paginate(items, limit, offset);
}

// ─── Media limits ─────────────────────────────────────────────────────────────

export async function updateMediaLimits(adminId: string, input: {
  photoMaxMB?: number; videoMaxMB?: number; videoMaxSeconds?: number; maxPhotos?: number;
}) {
  const updates: Record<string, unknown> = {};
  if (input.photoMaxMB !== undefined) updates['media.photo.maxMB'] = input.photoMaxMB;
  if (input.videoMaxMB !== undefined) updates['media.video.maxMB'] = input.videoMaxMB;
  if (input.videoMaxSeconds !== undefined) updates['media.video.maxSeconds'] = input.videoMaxSeconds;
  if (input.maxPhotos !== undefined) updates['media.maxPhotos'] = input.maxPhotos;
  for (const [key, value] of Object.entries(updates)) {
    await settings.set(key, value, { type: 'ADMIN', id: adminId });
    await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'SETTING_UPDATED', entity: 'Setting', entityId: key, after: { value } });
  }
  return { ok: true };
}

// ─── Catalog admin extras ─────────────────────────────────────────────────────

export async function adminGetOtherEntries(cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const rows = await db.$queryRaw<Array<{ categoryId: string; text: string; count: bigint }>>`
    SELECT "categoryId", lower("customOtherText") as text, COUNT(*) as count
    FROM "Listing"
    WHERE "isCustomOther" = true AND "customOtherText" IS NOT NULL AND "deletedAt" IS NULL
    GROUP BY "categoryId", lower("customOtherText")
    ORDER BY count DESC
    LIMIT ${limit + 1} OFFSET ${offset}
  `;
  const { createHash } = await import('crypto');
  const items = rows.map((r) => ({
    id: createHash('sha256').update(`${r.categoryId}|${r.text}`).digest('hex').slice(0, 16),
    categoryId: r.categoryId,
    text: r.text,
    count: Number(r.count),
  }));
  return paginate(items, limit, offset);
}

export async function adminPromoteOtherEntry(adminId: string, entryId: string, input: { nameEn?: string; nameAr?: string }) {
  // entryId is sha256(categoryId|text).slice(0,16) — we need to find the matching rows
  const { createHash } = await import('crypto');
  const rows = await db.$queryRaw<Array<{ categoryId: string; customOtherText: string }>>`
    SELECT DISTINCT "categoryId", lower("customOtherText") as "customOtherText"
    FROM "Listing"
    WHERE "isCustomOther" = true AND "customOtherText" IS NOT NULL AND "deletedAt" IS NULL
  `;
  const match = rows.find((r) =>
    createHash('sha256').update(`${r.categoryId}|${r.customOtherText}`).digest('hex').slice(0, 16) === entryId,
  );
  if (!match) throw E.notFound();

  const parent = await db.category.findUnique({ where: { id: match.categoryId } });
  if (!parent) throw E.notFound();

  const slug = `${parent.slug}-${match.customOtherText.replace(/\s+/g, '-').slice(0, 30)}-${Date.now()}`;
  const newCat = await db.$transaction(async (tx) => {
    const cat = await tx.category.create({
      data: {
        slug, parentId: match.categoryId,
        nameAr: input.nameAr ?? match.customOtherText,
        nameEn: input.nameEn ?? match.customOtherText,
        isActive: true,
        schemaVersion: 1,
      },
    });
    await tx.listing.updateMany({
      where: { categoryId: match.categoryId, isCustomOther: true, customOtherText: { equals: match.customOtherText, mode: 'insensitive' } },
      data: { categoryId: cat.id, isCustomOther: false, customOtherText: null },
    });
    await tx.category.update({ where: { id: match.categoryId }, data: { schemaVersion: { increment: 1 } } });
    return cat;
  });

  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'OTHER_ENTRY_PROMOTED', entity: 'Category', entityId: newCat.id, after: { slug, parentId: match.categoryId } });
  return newCat;
}
