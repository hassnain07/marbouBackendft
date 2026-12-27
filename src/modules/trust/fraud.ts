import { db } from '../../shared/db';
import { settings } from '../../shared/settings';

interface FraudWeights {
  recentListings: number;
  newAccount: number;
  dupText: number;
  dupImage: number;
  lowPrice: number;
  blacklistedContact: number;
  scamKeyword: number;
  abnormalReveal: number;
  paymentFlag: number;
  reportWeight: number;
}

const DEFAULT_WEIGHTS: FraudWeights = {
  recentListings: 20,
  newAccount: 15,
  dupText: 25,
  dupImage: 25,
  lowPrice: 15,
  blacklistedContact: 50,
  scamKeyword: 25,
  abnormalReveal: 10,
  paymentFlag: 30,
  reportWeight: 5,
};

export async function computeUserFraud(userId: string): Promise<number> {
  const w = await settings.get<FraudWeights>('fraud.weights', DEFAULT_WEIGHTS);
  let score = 0;

  const user = await db.user.findUnique({
    where: { id: userId },
    select: { createdAt: true, fraudScore: true },
  });
  if (!user) return 0;

  // New account < 24h
  if (Date.now() - user.createdAt.getTime() < 86400000) score += w.newAccount;

  // > 3 listings in last hour
  const hourAgo = new Date(Date.now() - 3600000);
  const recentCount = await db.listing.count({
    where: { ownerId: userId, publishedAt: { gte: hourAgo } },
  });
  if (recentCount > 3) score += w.recentListings;

  // Abnormal reveal volume: > 3x guestRevealsPerDay across listings in a rolling 24 h window
  const guestRevealsPerDay = await settings.get<number>('limits.guestRevealsPerDay', 20);
  const revealWindowStart = new Date(Date.now() - 24 * 3600000);
  const revealCount = await db.analyticsEvent.count({
    where: { type: 'contact_reveal', userId, createdAt: { gte: revealWindowStart } },
  });
  if (revealCount > guestRevealsPerDay * 3) score += w.abnormalReveal;

  // Flagged payments within the last 30 days only
  const payWindow = new Date(Date.now() - 30 * 86400000);
  const flaggedPayments = await db.payment.count({
    where: { userId, flags: { isEmpty: false }, createdAt: { gte: payWindow } },
  });
  if (flaggedPayments > 0) score += w.paymentFlag;

  // Reports (max 25 = 5 reports * 5 weight)
  const reportCount = await db.report.count({
    where: { targetType: 'USER', targetId: userId, status: 'OPEN' },
  });
  score += Math.min(reportCount * w.reportWeight, 25);

  // Scan signals from listings — each signal type counted once (not per listing)
  const listings = await db.listing.findMany({
    where: { ownerId: userId, deletedAt: null },
    select: { scan: true },
    take: 20,
    orderBy: { createdAt: 'desc' },
  });
  let hasBlacklisted = false, hasScamKw = false, hasDupText = false, hasDupImage = false;
  for (const l of listings) {
    const scan = l.scan as { flags?: string[] } | null;
    if (!scan?.flags) continue;
    if (scan.flags.includes('BLACKLISTED_CONTACT')) hasBlacklisted = true;
    if (scan.flags.includes('BANNED_KEYWORD') || scan.flags.includes('JOB_SCAM_PHRASE')) hasScamKw = true;
    if (scan.flags.includes('DUPLICATE_TEXT')) hasDupText = true;
    if (scan.flags.includes('IMAGE_DUPLICATE')) hasDupImage = true;
  }
  if (hasBlacklisted) score += w.blacklistedContact;
  if (hasScamKw) score += w.scamKeyword;
  if (hasDupText) score += w.dupText;
  if (hasDupImage) score += w.dupImage;

  return Math.min(100, score);
}

export async function computeListingFraud(listingId: string): Promise<number> {
  const w = await settings.get<FraudWeights>('fraud.weights', DEFAULT_WEIGHTS);
  let score = 0;

  const listing = await db.listing.findUnique({
    where: { id: listingId },
    select: { scan: true, ownerId: true, price: true, categoryId: true },
  });
  if (!listing) return 0;

  const scan = listing.scan as { flags?: string[] } | null;
  if (scan?.flags) {
    if (scan.flags.includes('BLACKLISTED_CONTACT')) score += w.blacklistedContact;
    if (scan.flags.includes('BANNED_KEYWORD') || scan.flags.includes('JOB_SCAM_PHRASE')) score += w.scamKeyword;
    if (scan.flags.includes('DUPLICATE_TEXT')) score += w.dupText;
    if (scan.flags.includes('IMAGE_DUPLICATE')) score += w.dupImage;
  }

  // Reports on this listing
  const reportCount = await db.report.count({
    where: { targetType: 'LISTING', targetId: listingId, status: 'OPEN' },
  });
  score += Math.min(reportCount * w.reportWeight, 25);

  // Price < 30% of comparable median
  if (listing.price) {
    const price = Number(listing.price);
    const comparables = await db.listing.findMany({
      where: { categoryId: listing.categoryId, status: 'ACTIVE', deletedAt: null, price: { not: null } },
      select: { price: true },
      take: 50,
    });
    if (comparables.length >= 5) {
      const prices = comparables.map((c) => Number(c.price)).sort((a, b) => a - b);
      const median = prices[Math.floor(prices.length / 2)];
      if (median > 0 && price < median * 0.3) score += w.lowPrice;
    }
  }

  return Math.min(100, score);
}
