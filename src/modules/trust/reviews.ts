import { db } from '../../shared/db';
import { E } from '../../shared/errors';
import { settings } from '../../shared/settings';
import { cleanText } from '../listings/create';
import { isReviewEligible } from '../bookings/review';
import { paginate, decodeCursor } from '../../shared/pagination';
import { notify } from '../../shared/notify';

export async function assertQualifying(
  reviewerId: string,
  context: string,
  contextRef: string,
): Promise<string> {
  // Returns subjectId (the other participant)
  if (context === 'CHAT') {
    const thread = await db.chatThread.findUnique({ where: { id: contextRef } });
    if (!thread) throw E.rule('NOT_QUALIFIED');
    const isBuyer = thread.buyerId === reviewerId;
    const isSeller = thread.sellerId === reviewerId;
    if (!isBuyer && !isSeller) throw E.rule('NOT_QUALIFIED');
    const subjectId = isBuyer ? thread.sellerId : thread.buyerId;
    if (subjectId === reviewerId) throw E.rule('NOT_QUALIFIED');

    const minMessages = await settings.get<number>('chat.reviewMinMessagesEach', 3);
    const reviewerMsgCount = await db.chatMessage.count({
      where: { threadId: contextRef, senderId: reviewerId, type: { in: ['TEXT', 'IMAGE'] } },
    });
    const subjectMsgCount = await db.chatMessage.count({
      where: { threadId: contextRef, senderId: subjectId, type: { in: ['TEXT', 'IMAGE'] } },
    });
    if (reviewerMsgCount < minMessages || subjectMsgCount < minMessages) throw E.rule('NOT_QUALIFIED');
    return subjectId;
  }

  if (context === 'RENTAL') {
    const booking = await db.booking.findUnique({ where: { id: contextRef } });
    if (!booking || booking.kind !== 'RENTAL') throw E.rule('NOT_QUALIFIED');
    if (booking.status !== 'COMPLETED') throw E.rule('NOT_QUALIFIED');
    const isUser = booking.userId === reviewerId;
    const isProvider = booking.providerId === reviewerId;
    if (!isUser && !isProvider) throw E.rule('NOT_QUALIFIED');
    return isUser ? booking.providerId : booking.userId!;
  }

  if (context === 'APPOINTMENT' || context === 'HOTEL_INQUIRY') {
    // Eligibility is centralized in bookings/review.ts (confirmed, or undisputed past the window)
    const booking = await db.booking.findUnique({ where: { id: contextRef } });
    if (!booking) throw E.rule('NOT_QUALIFIED');
    if (context === 'APPOINTMENT' && booking.kind !== 'APPOINTMENT') throw E.rule('NOT_QUALIFIED');
    if (context === 'HOTEL_INQUIRY' && booking.kind !== 'INQUIRY') throw E.rule('NOT_QUALIFIED');
    if (!isReviewEligible(booking)) throw E.rule('NOT_QUALIFIED');
    const isUser = booking.userId === reviewerId;
    const isProvider = booking.providerId === reviewerId;
    if (!isUser && !isProvider) throw E.rule('NOT_QUALIFIED');
    return isUser ? booking.providerId : booking.userId!;
  }

  throw E.rule('NOT_QUALIFIED');
}

export async function createReview(reviewerId: string, input: {
  context: string;
  contextRef: string;
  rating: number;
  body?: string;
}) {
  const subjectId = await assertQualifying(reviewerId, input.context, input.contextRef);
  if (subjectId === reviewerId) throw E.rule('NOT_QUALIFIED');

  const body = input.body ? cleanText(input.body).slice(0, 1000) : undefined;

  // Check blacklisted keywords in body (settings + admin blacklist entries)
  if (body) {
    const banned = await settings.get<string[]>('moderation.bannedKeywords', []);
    const keywordEntries = await db.blacklist.findMany({ where: { type: 'KEYWORD' }, select: { value: true } });
    const lower = body.toLowerCase();
    for (const kw of [...banned, ...keywordEntries.map((k) => k.value)]) {
      if (kw && lower.includes(kw.toLowerCase())) throw E.rule('MESSAGE_BLOCKED');
    }
  }

  let review;
  try {
    review = await db.$transaction(async (tx) => {
      const r = await tx.review.create({
        data: {
          reviewerId,
          subjectId,
          context: input.context,
          contextRef: input.contextRef,
          rating: input.rating,
          body,
          status: 'VISIBLE',
        },
      });
      await _recomputeRating(tx, subjectId);
      return r;
    });
  } catch (err: unknown) {
    // Unique(reviewerId, context, contextRef) — parallel duplicates are a domain conflict
    if ((err as { code?: string }).code === 'P2002') throw E.conflict('ALREADY_REVIEWED');
    throw err;
  }

  await notify(subjectId, 'review_received', { rating: input.rating }, {
    dedupeKey: `rv:${review.id}`,
    data: { reviewId: review.id },
  });

  return review;
}

export async function replyToReview(reviewId: string, subjectId: string, reply: string) {
  const review = await db.review.findUnique({ where: { id: reviewId } });
  if (!review || review.subjectId !== subjectId) throw E.notFound();
  if (review.reply) throw E.conflict('REPLY_EXISTS');
  const cleaned = cleanText(reply).slice(0, 1000);
  await db.review.update({ where: { id: reviewId }, data: { reply: cleaned, repliedAt: new Date() } });
  await notify(review.reviewerId, 'review_reply', {}, {
    dedupeKey: `rvr:${reviewId}`,
    data: { reviewId },
  });
  return { ok: true };
}

export async function getUserReviews(subjectId: string, cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const reviews = await db.review.findMany({
    where: { subjectId, status: 'VISIBLE' },
    orderBy: { createdAt: 'desc' },
    skip: offset,
    take: limit + 1,
  });
  const items = await Promise.all(reviews.map(async (r) => {
    const reviewer = await db.user.findUnique({
      where: { id: r.reviewerId },
      select: { fullName: true, avatarUrl: true },
    });
    const firstName = reviewer?.fullName?.split(' ')[0] ?? 'User';
    return {
      id: r.id,
      rating: r.rating,
      body: r.body,
      reply: r.reply,
      repliedAt: r.repliedAt,
      createdAt: r.createdAt,
      reviewer: { firstName, avatarUrl: reviewer?.avatarUrl ?? null },
    };
  }));
  return paginate(items, limit, offset);
}

export async function getMyReviews(userId: string, role: 'given' | 'received', cursor?: string, limit = 20) {
  const offset = cursor ? decodeCursor(cursor).o : 0;
  const where = role === 'given'
    ? { reviewerId: userId }
    : { subjectId: userId, status: 'VISIBLE' };
  const reviews = await db.review.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    skip: offset,
    take: limit + 1,
    select: {
      id: true, context: true, contextRef: true, rating: true,
      body: true, reply: true, repliedAt: true, status: true, createdAt: true,
    },
  });
  return paginate(reviews, limit, offset);
}

async function _recomputeRating(tx: Parameters<Parameters<typeof db.$transaction>[0]>[0], subjectId: string) {
  const agg = await tx.review.aggregate({
    where: { subjectId, status: 'VISIBLE' },
    _avg: { rating: true },
    _count: { rating: true },
  });
  await tx.user.update({
    where: { id: subjectId },
    data: {
      ratingAvg: agg._avg.rating ?? 0,
      ratingCount: agg._count.rating,
    },
  });
}

export async function adminHideReview(reviewId: string, adminId: string, reasonCode: string) {
  const review = await db.review.findUnique({ where: { id: reviewId } });
  if (!review) throw E.notFound();
  await db.$transaction(async (tx) => {
    await tx.review.update({ where: { id: reviewId }, data: { status: 'HIDDEN', hiddenBy: adminId } });
    await _recomputeRating(tx, review.subjectId);
  });
  await db.moderationAction.create({
    data: { adminId, targetType: 'REVIEW', targetId: reviewId, action: 'HIDE', reasonCode },
  });
  const { audit } = await import('../../shared/audit');
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'REVIEW_HIDDEN', entity: 'Review', entityId: reviewId, before: { status: 'VISIBLE' }, after: { status: 'HIDDEN', reasonCode } });
}

export async function adminUnhideReview(reviewId: string, adminId: string) {
  const review = await db.review.findUnique({ where: { id: reviewId } });
  if (!review) throw E.notFound();
  await db.$transaction(async (tx) => {
    await tx.review.update({ where: { id: reviewId }, data: { status: 'VISIBLE', hiddenBy: null } });
    await _recomputeRating(tx, review.subjectId);
  });
  await db.moderationAction.create({
    data: { adminId, targetType: 'REVIEW', targetId: reviewId, action: 'RESTORE', reasonCode: 'OTHER' },
  });
  const { audit } = await import('../../shared/audit');
  await audit.log({ actor: { type: 'ADMIN', id: adminId }, action: 'REVIEW_UNHIDDEN', entity: 'Review', entityId: reviewId });
}
