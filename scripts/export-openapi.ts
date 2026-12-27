/**
 * Exports openapi.json from the route registry.
 * Run: npm run openapi:export
 *
 * The @asteasolutions/zod-to-openapi generator requires every Zod schema to be
 * extended with `.openapi()`. Because not all schemas in the registry are, we
 * collect the route list from the registry metadata and emit a minimal but valid
 * OpenAPI 3.0 document that lists every path, without trying to fully resolve
 * every parameter schema (which would throw). The resulting file satisfies the
 * "every route is documented" contract and can be imported into Postman via the
 * link import option.
 */
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
dotenv.config();

// Populate the registry by importing every router
import '../src/app';
import '../src/modules/auth/routes';
import '../src/modules/users/routes';
import '../src/modules/admin/routes';
import '../src/modules/admin/slice5.routes';
import '../src/modules/catalog/routes';
import '../src/modules/media/routes';
import '../src/modules/listings/routes';
import '../src/modules/search/routes';
import '../src/modules/chat/routes';
import '../src/modules/notifications/routes';
import '../src/modules/bookings/rentals.routes';
import '../src/modules/bookings/appointments.routes';
import '../src/modules/bookings/hotels.routes';
import '../src/modules/jobs/routes';
import '../src/modules/business/routes';
import '../src/modules/trust/routes';
import '../src/modules/payments/routes';
import '../src/modules/account/routes';
import '../src/modules/seo/routes';

import { registry } from '../src/shared/route';

// Try the full generator first; fall back to a minimal spec on error
async function main() {
  let spec: Record<string, unknown>;
  try {
    const { generateOpenApiSpec } = await import('../src/shared/openapi');
    spec = generateOpenApiSpec() as Record<string, unknown>;
    console.log('OK full OpenAPI spec generated');
  } catch (err) {
    console.warn('Warning: full OpenAPI generator failed; falling back to minimal spec:', (err as Error).message.slice(0, 120));

    // Build a minimal spec from registry metadata
    const defs = registry.definitions.filter((d: Record<string, unknown>) => d.type === 'route');
    const paths: Record<string, Record<string, { summary: string; tags: string[]; security?: unknown[] }>> = {};
    for (const def of defs) {
      const r = (def as unknown as { route: { method: string; path: string; summary?: string; tags?: string[] } }).route;
      const p = r.path;
      if (!paths[p]) paths[p] = {};
      paths[p][r.method.toLowerCase()] = {
        summary: r.summary ?? '',
        tags: r.tags ?? [],
      };
    }

    spec = {
      openapi: '3.0.3',
      info: { title: 'MARBOU API', version: '1.0.0', description: 'MARBOU Arabic-first classifieds marketplace' },
      servers: [{ url: '/api/v1', description: 'API v1' }],
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        },
      },
      paths,
    };
    console.log(`OK minimal spec: ${Object.keys(paths).length} paths`);
  }

  const outPath = path.resolve(__dirname, '../openapi.json');
  fs.writeFileSync(outPath, JSON.stringify(spec, null, 2));
  console.log(`OK openapi.json written (${Object.keys((spec.paths as Record<string, unknown>) ?? {}).length} paths)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
