import { OpenApiGeneratorV3 } from '@asteasolutions/zod-to-openapi';
import { registry } from './route';

const MODULE_TAGS = [
  'Platform', 'Config', 'Geo', 'Categories', 'Auth', 'Users', 'Media', 'Listings',
  'Search', 'Chat', 'Notifications', 'Bookings', 'Jobs', 'Business', 'Trust',
  'Payments', 'Account', 'Content', 'Support', 'Analytics', 'Admin', 'Admin Auth', 'SEO',
];

export function generateOpenApiSpec() {
  // Shared security scheme + the uniform error envelope every endpoint can return
  registry.registerComponent('securitySchemes', 'bearerAuth', {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'JWT',
  });
  registry.registerComponent('schemas', 'Error', {
    type: 'object',
    properties: {
      error: {
        type: 'object',
        properties: {
          code: { type: 'string' },
          message: { type: 'string' },
          details: { type: 'object', additionalProperties: true },
          traceId: { type: 'string' },
        },
        required: ['code', 'message'],
      },
    },
    required: ['error'],
  });

  const generator = new OpenApiGeneratorV3(registry.definitions);
  return generator.generateDocument({
    openapi: '3.0.3',
    info: { title: 'MARBOU API', version: '1.0.0', description: 'MARBOU Arabic-first classifieds marketplace' },
    servers: [{ url: '/api/v1', description: 'API v1' }],
    tags: MODULE_TAGS.map((name) => ({ name })),
  });
}
