import type { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { env } from '../config/env';

function limited(_req: Request, res: Response) {
  // 429 + Retry-After on every limited endpoint (uniform error code RATE_LIMITED)
  res.setHeader('Retry-After', '60'); // one window; per-route windows share 60 s
  res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many requests' } });
}

export const strictLimiter = rateLimit({
  windowMs: 60_000,
  max: env.RATE_LIMIT_STRICT_PER_MIN,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
  handler: limited,
  skip: () => env.NODE_ENV === 'test',
});

export const normalLimiter = rateLimit({
  windowMs: 60_000,
  max: env.RATE_LIMIT_NORMAL_PER_MIN,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
  handler: limited,
  skip: () => env.NODE_ENV === 'test',
});

// Search/discovery endpoints (public surface)
export const searchLimiter = rateLimit({
  windowMs: 60_000,
  max: env.RATE_LIMIT_SEARCH_PER_MIN,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
  handler: limited,
  skip: () => env.NODE_ENV === 'test',
});

// Chat message sends
export const messageLimiter = rateLimit({
  windowMs: 60_000,
  max: env.RATE_LIMIT_MESSAGES_PER_MIN,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
  handler: limited,
  skip: () => env.NODE_ENV === 'test',
});

// Events ingestion — keyed per device header in addition to IP
const baseEventsOpts = {
  windowMs: 60_000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
  handler: limited,
  skip: () => env.NODE_ENV === 'test',
} as const;

export const eventsIpLimiter = rateLimit({ ...baseEventsOpts, max: env.RATE_LIMIT_EVENTS_PER_MIN });
export const eventsDeviceLimiter = rateLimit({
  ...baseEventsOpts,
  max: env.RATE_LIMIT_EVENTS_PER_MIN,
  keyGenerator: (req: Request) => String(req.headers['x-device-id'] ?? req.ip ?? 'anon'),
});

export const limiters = {
  strict: strictLimiter,
  normal: normalLimiter,
  search: searchLimiter,
  messages: messageLimiter,
  events: eventsIpLimiter, // defineRoute stacks the device limiter too (see shared/route.ts)
  eventsIp: eventsIpLimiter,
  eventsDevice: eventsDeviceLimiter,
};
