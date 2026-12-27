/**
 * Load seed — bulk-inserts a large dataset for performance measurement.
 * Run: npm run db:seed:load -- --listings 100000
 * Prerequisite: npm run db:seed (categories + places exist).
 */
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import dotenv from 'dotenv';
dotenv.config();

const db = new PrismaClient();

function argNumber(name: string, dflt: number): number {
  const argv = process.argv.slice(2);
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && argv[i + 1]) return Number(argv[i + 1]);
  const inline = argv.find((a) => a.startsWith(`--${name}=`));
  if (inline) return Number(inline.split('=')[1]);
  return dflt;
}

const rand = (n: number) => Math.floor(Math.random() * n);

async function main() {
  if ((process.env.NODE_ENV ?? 'development') === 'production') {
    throw new Error('db:seed:load refused: NODE_ENV=production');
  }
  const target = argNumber('listings', 100_000);
  const BATCH = 5_000;
  const OWNER_COUNT = 200;

  const cats = await db.category.findMany({ where: { isActive: true, isArchived: false }, select: { id: true }, take: 40 });
  const cities = await db.place.findMany({ where: { level: 'CITY' }, select: { id: true }, take: 20 });
  if (!cats.length || !cities.length) throw new Error('db:seed:load prerequisite missing: run npm run db:seed first');

  // Idempotent teardown of the load namespace
  const prevLoadUsers = await db.user.findMany({ where: { email: { startsWith: 'load_u' } }, select: { id: true } });
  if (prevLoadUsers.length) {
    const ids = prevLoadUsers.map((u) => u.id);
    const prevListings = await db.listing.findMany({ where: { ownerId: { in: ids } }, select: { id: true } });
    const prevIds = prevListings.map((l) => l.id);
    if (prevIds.length) {
      await db.chatThread.updateMany({ where: { listingId: { in: prevIds } }, data: { listingId: null } });
      await db.listingMedia.deleteMany({ where: { listingId: { in: prevIds } } });
      await db.listingView.deleteMany({ where: { listingId: { in: prevIds } } });
      await db.favorite.deleteMany({ where: { listingId: { in: prevIds } } });
      await db.report.deleteMany({ where: { targetId: { in: prevIds } } });
      await db.listing.deleteMany({ where: { id: { in: prevIds } } });
    }
    await db.session.deleteMany({ where: { userId: { in: ids } } });
    await db.user.deleteMany({ where: { id: { in: ids } } });
  }

  const pwHash = await bcrypt.hash('Password1!', 4);
  const ownerIds: string[] = [];
  for (let i = 0; i < OWNER_COUNT; i++) {
    const u = await db.user.create({
      data: {
        email: `load_u${i}@load.local`, passwordHash: pwHash,
        fullName: `Load User ${i}`, language: 'AR',
        emailVerifiedAt: new Date(), capabilities: ['SELLER'] as never,
      },
    });
    ownerIds.push(u.id);
  }

  const TYPES = ['SALE', 'RENT', 'WANTED', 'SERVICE', 'JOB'] as const;
  const now = Date.now();
  let created = 0;
  while (created < target) {
    const size = Math.min(BATCH, target - created);
    const rows: Record<string, unknown>[] = [];
    for (let b = 0; b < size; b++) {
      const i = created + b;
      const type = TYPES[i % 5];
      const title = `[load] Item ${i} ${type}`;
      const description = `Load dataset description ${i} with representative words شقة سيارة for trigram matching and realistic text length across the corpus.`;
      rows.push({
        ownerId: ownerIds[i % OWNER_COUNT],
        categoryId: cats[i % cats.length].id,
        cityId: cities[i % cities.length].id,
        listingType: type,
        title, description,
        searchText: `${title} ${description}`.toLowerCase().slice(0, 900),
        price: type === 'WANTED' || type === 'JOB' ? null : 500 + rand(900_000),
        currency: i % 4 === 0 ? 'USD' : 'SDG',
        status: 'ACTIVE',
        lat: 8.6 + Math.random() * 14,
        lng: 22 + Math.random() * 16,
        pubLat: 8.6 + Math.random() * 14,
        pubLng: 22 + Math.random() * 16,
        contactOptions: { call: true, whatsapp: true, chat: true } as never,
        dynamicAttributes: {} as never,
        publishedAt: new Date(now - rand(30) * 86400_000),
        expiresAt: new Date(now + 30 * 86400_000),
      });
    }
    await db.listing.createMany({ data: rows as never, skipDuplicates: true });
    created += size;
    console.log(`  inserted ${created}/${target}`);
  }

  await db.$executeRawUnsafe('ANALYZE "Listing"');
  console.log(`✅ Load seed complete: ${created} listings across ${OWNER_COUNT} owners; ANALYZE ran`);
}

main()
  .catch((e) => { console.error('❌ Load seed failed:', e); process.exit(1); })
  .finally(() => db.$disconnect());
