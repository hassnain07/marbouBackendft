import express, { type Request, type Response, type NextFunction } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import pinoHttp from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import { randomUUID } from 'crypto';
import { env } from './config/env';
import { requireAuth } from './shared/auth';
import { errorMiddleware, setErrorRecorder } from './shared/errors';
import { recordError } from './modules/admin/dashboard';
import { normalLimiter } from './shared/rateLimit';
import { settings } from './shared/settings';
import { authRouter } from './modules/auth/routes';
import { usersRouter } from './modules/users/routes';
import { adminRouter } from './modules/admin/routes';
import { adminSlice5Router } from './modules/admin/slice5.routes';
import { catalogRouter } from './modules/catalog/routes';
import { mediaRouter } from './modules/media/routes';
import { listingsRouter } from './modules/listings/routes';
import { searchRouter } from './modules/search/routes';
import { chatRouter } from './modules/chat/routes';
import { notificationsRouter } from './modules/notifications/routes';
import { rentalsRouter } from './modules/bookings/rentals.routes';
import { appointmentsRouter } from './modules/bookings/appointments.routes';
import { hotelsRouter } from './modules/bookings/hotels.routes';
import { jobsRouter } from './modules/jobs/routes';
import { businessRouter } from './modules/business/routes';
import { trustRouter } from './modules/trust/routes';
import { paymentsRouter } from './modules/payments/routes';
import { accountRouter } from './modules/account/routes';
import { seoRouter } from './modules/seo/routes';
import { storage } from './shared/storage';
import { db } from './shared/db';
import { generateOpenApiSpec } from './shared/openapi';
import { getLastOtp } from './shared/email';
import path from 'path';
import fs from 'fs';

const EXEMPT_PATHS = ['/health', '/api/v1/health', '/api/v1/config', '/api/v1/translations', '/docs', '/openapi.json'];
const ADMIN_PATHS = ['/api/v1/admin'];

export function createApp() {
  const app = express();

  // Wire 5xx recorder for system health
  setErrorRecorder(recordError);

  // Trust proxy
  if (env.TRUST_PROXY) app.set('trust proxy', env.TRUST_PROXY);

  // ─── Logging (PII redaction; requestId propagation) ──────────────────────────
  app.use(pinoHttp({
    genReqId: () => randomUUID(),
    customProps: (req) => ({ traceId: req.id }),
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-device-id"]',
        'req.body.password',
        'req.body.newPassword',
        'req.body.currentPassword',
        'req.body.code',
        'req.body.otp',
        'req.body.token',
        'req.body.idToken',
        'req.body.refreshToken',
        'req.body.phone',
        'req.body.email',
      ],
      censor: '[REDACTED]',
    },
  }));

  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { traceId: string }).traceId = (req as Request & { id?: string }).id ?? randomUUID();
    next();
  });

  // ─── Security ────────────────────────────────────────────────────────────────
  // CSP: JSON API denies everything by default; /docs relaxes inline assets; /files
  // serves user media with a resource-policy scoped to images/media.
  const apiCsp = helmet.contentSecurityPolicy({
    directives: {
      defaultSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'none'"],
      formAction: ["'none'"],
    },
  });
  const filesCsp = helmet.contentSecurityPolicy({
    directives: {
      defaultSrc: ["'none'"],
      sandbox: ['allow-scripts'],
      imgSrc: ["'self'", 'data:'],
      mediaSrc: ["'self'"],
    },
  });
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith('/docs')) {
      helmet({
        contentSecurityPolicy: {
          directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'"],
            styleSrc: ["'self'", "'unsafe-inline'"],
            imgSrc: ["'self'", 'data:'],
          },
        },
      })(req, res, next);
    } else if (req.path.startsWith('/files') || req.path.startsWith('/media')) {
      helmet()(req, res, (err?: unknown) => {
        if (err) return next(err);
        filesCsp(req, res, next);
      });
    } else {
      helmet()(req, res, (err?: unknown) => {
        if (err) return next(err);
        apiCsp(req, res, next);
      });
    }
  });

  // ─── CORS ───────────────────────────────────────────────────────────────────
  const allowedOrigins = env.CORS_ORIGINS.split(',').map((o) => o.trim());
  app.use(cors({
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
      // Return 403, not 500 (B10)
      cb(null, false);
    },
    credentials: true,
  }));

  app.use(compression());
  app.use(express.json({ limit: '1mb' }));

  // Reject unsupported content types on JSON API routes (uploads use multipart upstream)
  app.use('/api/v1', (req: Request, res: Response, next: NextFunction) => {
    const method = req.method.toUpperCase();
    if (!['POST', 'PUT', 'PATCH'].includes(method) || req.path.startsWith('/media') || req.path.startsWith('/admin/media')) return next();
    const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (type && !['application/json', 'multipart/form-data', 'application/x-www-form-urlencoded'].includes(type)) {
      res.status(415).json({ error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Unsupported Content-Type' } });
      return;
    }
    next();
  });

  // ─── Language ───────────────────────────────────────────────────────────────
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const header = req.headers['accept-language'] ?? 'ar';
    (req as Request & { lang: string }).lang = header.startsWith('en') ? 'en' : 'ar';
    next();
  });

  // ─── Maintenance ────────────────────────────────────────────────────────────
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    const isExempt =
      EXEMPT_PATHS.some((p) => req.path.startsWith(p)) ||
      ADMIN_PATHS.some((p) => req.path.startsWith(p)) ||
      req.path.startsWith('/dev');
    if (isExempt) return next();
    try {
      const maintenance = await settings.get<{ enabled: boolean; messageAr?: string; messageEn?: string }>(
        'app.maintenance', { enabled: false },
      );
      if (maintenance.enabled) {
        const lang = (req as Request & { lang?: string }).lang ?? 'ar';
        const message = lang === 'en' ? maintenance.messageEn : maintenance.messageAr;
        return res.status(503).json({ error: { code: 'MAINTENANCE', message: message ?? 'Under maintenance' } });
      }
    } catch { /* ignore */ }
    next();
  });

  // ─── Min version ────────────────────────────────────────────────────────────
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    const appVersion = req.headers['x-app-version'] as string | undefined;
    const platform = req.headers['x-platform'] as string | undefined;
    if (!appVersion || !platform) return next();
    const isExempt =
      EXEMPT_PATHS.some((p) => req.path.startsWith(p)) ||
      ADMIN_PATHS.some((p) => req.path.startsWith(p)) ||
      req.path.startsWith('/dev');
    if (isExempt) return next();
    try {
      const minVersion = await settings.get<Record<string, string>>('app.minVersion', {});
      const min = minVersion[platform.toLowerCase()];
      if (min && compareVersions(appVersion, min) < 0) {
        return res.status(426).json({ error: { code: 'APP_UPDATE_REQUIRED', message: 'Please update the app' } });
      }
    } catch { /* ignore */ }
    next();
  });

  // ─── Rate limiting ──────────────────────────────────────────────────────────
  app.use('/api/v1', normalLimiter);

  // ─── Static files (local storage public) ────────────────────────────────────
  const storagePath = path.resolve(env.STORAGE_LOCAL_PATH, 'public');
  if (!fs.existsSync(storagePath)) fs.mkdirSync(storagePath, { recursive: true });
  app.use('/files', express.static(storagePath));

  // ─── Private media endpoint ──────────────────────────────────────────────────
  app.get('/media/private/:token', async (req: Request, res: Response) => {
    const result = storage.verifyToken(req.params.token);
    if (!result) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Invalid or expired link' } });
    const asset = await db.mediaAsset.findUnique({ where: { id: result.mediaId } });
    if (!asset) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    const buf = storage.readFile(asset.key, true);
    if (!buf) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'File not found' } });
    res.setHeader('Content-Type', asset.mime);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(buf);
  });

  // ─── API routes ─────────────────────────────────────────────────────────────
  app.use('/api/v1', catalogRouter);
  app.use('/api/v1', authRouter);
  app.use('/api/v1', usersRouter);
  app.use('/api/v1', adminRouter);
  app.use('/api/v1', adminSlice5Router);
  app.use('/api/v1', mediaRouter);
  app.use('/api/v1', listingsRouter);
  app.use('/api/v1', searchRouter);
  app.use('/api/v1', chatRouter);
  app.use('/api/v1', notificationsRouter);
  app.use('/api/v1', rentalsRouter);
  app.use('/api/v1', appointmentsRouter);
  app.use('/api/v1', hotelsRouter);
  app.use('/api/v1', jobsRouter);
  app.use('/api/v1', businessRouter);
  app.use('/api/v1', trustRouter);
  app.use('/api/v1', paymentsRouter);
  app.use('/api/v1', accountRouter);

  // ─── SEO routes (root level, no /api/v1 prefix) ────────────────────────────
  app.use('/', seoRouter);

  // ─── OpenAPI (generated from registry at runtime) ───────────────────────────
  let cachedSpec: ReturnType<typeof generateOpenApiSpec> | null = null;
  app.get('/openapi.json', (_req, res) => {
    if (!cachedSpec) cachedSpec = generateOpenApiSpec();
    res.json(cachedSpec);
  });

  app.use('/docs', swaggerUi.serve);
  app.get('/docs', (_req: Request, res: Response, next: NextFunction) => {
    if (!cachedSpec) cachedSpec = generateOpenApiSpec();
    const html = swaggerUi.generateHTML(cachedSpec);
    res.send(html);
    void next;
  });

  // ─── Dev helpers ────────────────────────────────────────────────────────────
  if (env.DEV_HELPERS && env.NODE_ENV !== 'production') {
    const devRouter = express.Router();
    devRouter.get('/last-otp', (req: Request, res: Response) => {
      // A raw '+' in a query string is decoded to a space; real emails never contain spaces.
      const email = ((req.query.email as string) ?? '').trim().replace(/ /g, '+').toLowerCase();
      const purpose = (req.query.purpose as string) ?? 'REGISTER';
      const code = getLastOtp(email, purpose);
      if (!code) return res.status(404).json({ error: { code: 'OTP_NOT_FOUND', message: 'No OTP found' } });
      res.json({ code });
    });
    app.use('/dev', devRouter);
  }

  // ─── OpenAPI (served from the registry at runtime; never in production) ─────
  if (env.NODE_ENV !== 'production') {
    let cachedApiSpec: ReturnType<typeof generateOpenApiSpec> | null = null;
    app.get('/api/v1/openapi.json', (_req: Request, res: Response) => {
      if (!cachedApiSpec) cachedApiSpec = generateOpenApiSpec();
      res.json(cachedApiSpec);
    });
  }

  // ─── Health (root alias; /api/v1/health lives in the catalog router) ────────
  app.get('/health', (_req: Request, res: Response) => {
    res.json({ ok: true, uptimeSec: Math.floor(process.uptime()) });
  });

  // ─── 404 ────────────────────────────────────────────────────────────────────
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
  });

  // ─── Error handler ──────────────────────────────────────────────────────────
  app.use(errorMiddleware);

  return app;
}

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
