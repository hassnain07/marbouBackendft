/**
 * Demo seed — a small, idempotent slice of realistic data for local demos.
 * Prerequisite: `npm run db:seed` has run (settings, categories, places, admins).
 * Run: npm run db:seed:demo   (refuses when NODE_ENV=production)
 */
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import dotenv from 'dotenv';
dotenv.config();

const db = new PrismaClient();
const DOMAIN = '@demo.marbou.test';

async function main() {
  if ((process.env.NODE_ENV ?? 'development') === 'production') {
    throw new Error('db:seed:demo refused: NODE_ENV=production');
  }

  const emails = [
    `individual${DOMAIN}`, `buyer${DOMAIN}`, `bizowner${DOMAIN}`, `bizstaff${DOMAIN}`,
    `employer${DOMAIN}`, `candidate${DOMAIN}`, `provider${DOMAIN}`, `extra1${DOMAIN}`,
    `extra2${DOMAIN}`, `extra3${DOMAIN}`,
  ];
  const staffAdminEmails = [
    ['mod', 'CONTENT_MODERATOR'], ['sup', 'SUPPORT_AGENT'], ['fin', 'FINANCIAL_AUDITOR'],
  ] as const;

  // ── Idempotent teardown of the demo namespace ───────────────────────────────
  const demoUsers = await db.user.findMany({ where: { email: { endsWith: DOMAIN } }, select: { id: true } });
  const demoIds = demoUsers.map((u) => u.id);
  if (demoIds.length) {
    const demoListings = await db.listing.findMany({ where: { ownerId: { in: demoIds } }, select: { id: true } });
    const demoListingIds = demoListings.map((l) => l.id);
    await db.chatThread.deleteMany({ where: { listingId: { in: demoListingIds } } });
    await db.listingMedia.deleteMany({ where: { listingId: { in: demoListingIds } } });
    await db.listingView.deleteMany({ where: { listingId: { in: demoListingIds } } });
    await db.favorite.deleteMany({ where: { userId: { in: demoIds } } });
    await db.report.deleteMany({ where: { OR: [{ reporterId: { in: demoIds } }, { targetId: { in: demoListingIds } }] } });
    await db.jobApplication.deleteMany({ where: { candidateId: { in: demoIds } } });
    await db.payment.deleteMany({ where: { userId: { in: demoIds } } });
    await db.booking.deleteMany({ where: { OR: [{ userId: { in: demoIds } }, { providerId: { in: demoIds } }] } });
    await db.candidateProfile.deleteMany({ where: { userId: { in: demoIds } } });
    await db.savedSearch.deleteMany({ where: { userId: { in: demoIds } } });
    await db.notification.deleteMany({ where: { userId: { in: demoIds } } });
    await db.session.deleteMany({ where: { userId: { in: demoIds } } });
    await db.socialIdentity.deleteMany({ where: { userId: { in: demoIds } } });
    await db.businessStaff.deleteMany({ where: { userId: { in: demoIds } } });
    await db.businessProfile.deleteMany({ where: { ownerId: { in: demoIds } } });
    await db.mediaAsset.deleteMany({ where: { ownerId: { in: demoIds } } });
    await db.listing.deleteMany({ where: { ownerId: { in: demoIds } } });
    await db.user.deleteMany({ where: { id: { in: demoIds } } });
  }

  const pwHash = await bcrypt.hash('Password1!', 10);
  const mkUser = (email: string, caps: string[], extra: Record<string, unknown> = {}) =>
    db.user.create({
      data: {
        email, passwordHash: pwHash, fullName: `Demo ${email.split(DOMAIN)[0]}`,
        language: 'AR', emailVerifiedAt: new Date(), capabilities: caps as never,
        phone: '+2499110000' + String(Math.abs(email.length) % 90 + 10),
        ...extra,
      },
    });

  const individual = await mkUser(emails[0], ['SELLER']);
  const buyer = await mkUser(emails[1], []);
  const bizowner = await mkUser(emails[2], ['SELLER', 'DEALER']);
  const bizstaff = await mkUser(emails[3], []);
  const employer = await mkUser(emails[4], ['SELLER', 'EMPLOYER'], {
    employerProfile: { companyName: 'Demo Trading Co' } as never,
  });
  const candidate = await mkUser(emails[5], ['CANDIDATE']);
  await db.candidateProfile.create({
    data: { userId: candidate.id, city: 'Khartoum', summary: 'Demo candidate', skills: ['driving'] } as never,
  });
  const provider = await mkUser(emails[6], ['SELLER', 'SERVICE_PROVIDER'], {
    serviceProfile: {
      isActive: true, timezone: 'Africa/Khartoum', slotMinutes: 60, capacityPerSlot: 1,
      workingHours: { sat: [['09:00', '13:00']], sun: [['09:00', '13:00']], mon: [['09:00', '13:00']], tue: [['09:00', '13:00']], wed: [['09:00', '13:00']], thu: [['09:00', '13:00']], fri: [] },
    } as never,
  });
  for (const e of emails.slice(7)) await mkUser(e, ['SELLER']);

  const biz = await db.businessProfile.create({
    data: {
      ownerId: bizowner.id, type: 'DEALER', name: 'Demo Motors',
      slug: `demo-motors-${Date.now()}`, contacts: { phone: '+249911000099' } as never,
    },
  });
  await db.businessStaff.create({
    data: { businessId: biz.id, userId: bizstaff.id, email: emails[3], role: 'EDITOR', acceptedAt: new Date() },
  });

  for (const [prefix, role] of staffAdminEmails) {
    await db.adminUser.upsert({
      where: { email: `${prefix}${DOMAIN}` },
      create: { email: `${prefix}${DOMAIN}`, passwordHash: await bcrypt.hash('Admin#12345', 10), fullName: `Demo ${role}`, role },
      update: { role },
    });
  }

  // ── Catalog anchors from the base seed ───────────────────────────────────────
  const cats = await db.category.findMany({ where: { isActive: true, isArchived: false }, select: { id: true, slug: true }, orderBy: { slug: 'asc' } });
  const cities = await db.place.findMany({ where: { level: 'CITY' }, select: { id: true }, take: 10 });
  if (!cats.length || !cities.length) throw new Error('db:seed:demo prerequisite missing: run npm run db:seed first');

  const owners = [individual, bizowner, bizstaff, employer, provider, ...demoUsers.length ? [] : []].filter(Boolean) as { id: string }[];
  const TYPES = ['SALE', 'RENT', 'WANTED', 'SERVICE', 'JOB'] as const;

  const listingsToCreate: Record<string, unknown>[] = [];
  for (let i = 0; i < 60; i++) {
    const owner = owners[i % owners.length].id;
    const cat = cats[i % cats.length].id;
    const city = cities[i % cities.length].id;
    const type = TYPES[i % TYPES.length];
    const title = `[demo] Listing ${i} ${type}`;
    const description = `Demo description for listing ${i}: representative text in good condition, available in Khartoum for viewing.`;
    listingsToCreate.push({
      ownerId: owner,
      categoryId: cat,
      cityId: city,
      listingType: type,
      title, description,
      searchText: `${title} ${description}`.toLowerCase().slice(0, 900),
      price: type === 'WANTED' || type === 'JOB' ? null : 1000 + i * 25,
      currency: i % 3 === 0 ? 'USD' : 'SDG',
      status: 'ACTIVE',
      lat: 12 + (i % 10) * 0.6,
      lng: 30 + (i % 7) * 0.7,
      pubLat: 12 + (i % 10) * 0.6,
      pubLng: 30 + (i % 7) * 0.7,
      contactOptions: { call: true, whatsapp: true, chat: true } as never,
      dynamicAttributes: {} as never,
      publishedAt: new Date(Date.now() - i * 3600_000),
      expiresAt: new Date(Date.now() + 30 * 86400_000),
      ...(i % 9 === 0 && owner === bizowner.id ? { businessId: biz.id } : {}),
    });
  }
  await db.listing.createMany({ data: listingsToCreate as never });
  const demoListings = await db.listing.findMany({ where: { title: { startsWith: '[demo]' } }, select: { id: true, listingType: true }, orderBy: { publicSeq: 'asc' } });

  // Placeholder media for a third of the listings
  const assetRows = demoListings.slice(0, 20).map((l, idx) => ({
    ownerId: owners[idx % owners.length].id,
    kind: 'IMAGE', isPrivate: false,
    key: `demo/asset-${idx}.webp`,
    url: `http://localhost:4000/files/demo/asset-${idx}.webp`,
    sizeBytes: 12_000, mime: 'image/webp', width: 400, height: 300,
    attachedAt: new Date(),
  }));
  const assets = await Promise.all(assetRows.map((r) => db.mediaAsset.create({ data: r as never })));
  await db.listingMedia.createMany({
    data: demoListings.slice(0, 20).map((l, idx) => ({
      listingId: l.id, mediaId: assets[idx % assets.length].id,
      url: assets[idx % assets.length].url!, position: 0, isCover: true,
    })) as never,
  });

  // Chat threads + messages
  const jobListing = demoListings.find((l) => l.listingType === 'JOB') ?? demoListings[0];
  const saleListing = demoListings.find((l) => l.listingType === 'SALE') ?? demoListings[1];
  const mkThread = async (listingId: string) => {
    const t = await db.chatThread.create({
      data: { listingId, buyerId: buyer.id, sellerId: individual.id, lastMessageAt: new Date() } as never,
    });
    for (let m = 0; m < 3; m++) {
      await db.chatMessage.create({
        data: {
          threadId: t.id, senderId: m % 2 === 0 ? buyer.id : individual.id,
          type: 'TEXT', body: `demo message ${m}`, idempotencyKey: `demo-${t.id}-${m}`,
          sentAt: new Date(Date.now() - (3 - m) * 60_000),
        } as never,
      });
    }
    return t;
  };
  await mkThread(saleListing.id);
  await mkThread(jobListing.id);

  // One completed rental and one confirmed appointment
  await db.booking.create({
    data: {
      kind: 'RENTAL', listingId: saleListing.id, providerId: individual.id, userId: buyer.id,
      startsAt: new Date(Date.now() - 3 * 86400_000), endsAt: new Date(Date.now() - 86400_000),
      status: 'COMPLETED', completedAt: new Date(Date.now() - 86400_000),
      confirmedAt: new Date(Date.now() - 4 * 86400_000),
      details: { terms: 'demo rental terms' } as never,
    } as never,
  });
  const startsAt = new Date(Date.now() + 86400_000);
  await db.booking.create({
    data: {
      kind: 'APPOINTMENT', providerId: provider.id, userId: buyer.id,
      startsAt, endsAt: new Date(startsAt.getTime() + 3600_000),
      status: 'CONFIRMED', confirmedAt: new Date(),
      details: { slot: 'demo' } as never,
    } as never,
  });

  // Job application by the demo candidate
  await db.jobApplication.create({
    data: {
      listingId: jobListing.id, candidateId: candidate.id, tier: 'QUICK',
      snapshot: { fullName: 'Demo candidate', phone: '+249911000055', city: 'Khartoum' } as never,
      status: 'SUBMITTED',
    } as never,
  });

  // A few OPEN reports against one listing
  for (let r = 0; r < 3; r++) {
    await db.report.create({
      data: {
        reporterId: [buyer.id, candidate.id, provider.id][r],
        targetType: 'LISTING', targetId: demoListings[2].id,
        reason: 'SCAM', status: 'OPEN', priority: (r + 1) * 10,
      } as never,
    });
  }

  // Payments: one pending, one approved (invoice number from the shared sequence)
  await db.payment.create({
    data: { userId: buyer.id, purpose: 'TEST', amount: 250, currency: 'SDG', reference: 'DEMO-PENDING-1', state: 'PENDING' } as never,
  });
  const seq = await db.$queryRaw<[{ nextval: bigint }]>`SELECT nextval('payment_invoice_seq')`;
  await db.payment.create({
    data: {
      userId: buyer.id, purpose: 'TEST', amount: 900, currency: 'USD',
      reference: 'DEMO-APPROVED-1', state: 'APPROVED',
      invoiceNo: Number(seq[0].nextval), decidedAt: new Date(),
    } as never,
  });

  console.log(`✅ Demo seed complete: ${emails.length} users, ${demoListings.length} listings, threads, booking, application, reports, payments`);
}

main()
  .catch((e) => { console.error('❌ Demo seed failed:', e); process.exit(1); })
  .finally(() => db.$disconnect());
