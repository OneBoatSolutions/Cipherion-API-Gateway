import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import {
  DocumentBuilder,
  type OpenAPIObject,
  type OperationObject,
  type PathItemObject,
  type SecuritySchemeObject,
  type ServerObject,
  SwaggerModule,
} from '@nestjs/swagger';
import { ADMIN_KEY_SCHEME } from './admin/admin-key-scheme.js';
import { API_PREFIX } from './app.setup.js';
import { auth } from './auth.js';
import { apiDocsEnabled } from './config/env.js';
import { withQuietNestApp } from './lib/quiet-nest-app.js';
import {
  CERTIFICATE_SCHEME,
  ENGINE_TAG,
  SESSION_SCHEME,
} from './engine/engine-docs.js';

export const DOCS_PATH = 'docs';
const AUTH_PATH = `/${API_PREFIX}/auth`;

// Better Auth lists these, but they can't work here, so they're left out: change
// email and delete user aren't enabled, the reset link's landing route always
// answers 404 (beforeAuth in auth.ts), and one-time tokens are made only by the
// gateway (disableClientRequest). DISABLED_AUTH_PATHS are already left out.
const UNUSABLE_AUTH_PATHS = [
  '/change-email',
  '/delete-user',
  '/delete-user/callback',
  '/reset-password/{token}',
  '/one-time-token/generate',
];

const HTTP_METHODS = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
] as const;

// Serves Swagger UI at /api/v1/docs and the JSON document at /api/v1/docs-json.
// Skipped in production. Swagger registers these routes directly on Fastify,
// so they sit outside the AuthGuard and need no session.
export async function setupOpenApi(app: NestFastifyApplication): Promise<void> {
  if (!apiDocsEnabled) {
    return;
  }

  const config = new DocumentBuilder()
    .setOpenAPIVersion('3.1.0')
    .setTitle('Cipherion API Gateway')
    .setDescription(
      'Unified API gateway for the Cipherion product suite, hosting the Dashboard and CipSeq backends. ' +
        'Protected routes need the session cookie set by `POST /api/v1/auth/sign-in/email`.',
    )
    .setVersion(process.env.npm_package_version ?? '0.0.1')
    .addCookieAuth('better-auth.session_token')
    // Declared up front so Swagger UI lists the sections in this order.
    .addTag('gateway', 'Gateway information')
    .addTag('health', 'Liveness and readiness probes')
    .addTag('auth', 'Better Auth endpoints (sign-up, sign-in, sessions)')
    .addTag(
      'dashboard',
      'Profile, settings and account activity of the signed-in user',
    )
    .addTag(
      'workspace',
      'Everything the signed-in user is a part of, in one read',
    )
    .addTag('terms', 'Reading and accepting the Terms and Conditions')
    .addTag(
      'billing',
      'Paid tiers and subscriptions, paid through Razorpay Checkout',
    )
    .addTag('cipseq', 'CipSeq projects, groups and their keys')
    .addTag(
      ENGINE_TAG,
      'The engine listener: a separate TLS port (`DEVICE_ENGINE_PORT`, 3443 by default) for the engine on each device. TLS 1.3 with `SecP256r1MLKEM768` only, and the engine pins the server key, so "Try it out" from a browser won\'t reach it. Only these routes are served there',
    )
    .addSecurity(SESSION_SCHEME, {
      type: 'http',
      scheme: 'bearer',
      description:
        'The signed session token from the `set-auth-token` header at sign-in. Engine listener only',
    })
    .addSecurity(ADMIN_KEY_SCHEME, {
      type: 'http',
      scheme: 'bearer',
      description:
        'An admin API key (`cip_admin_…`), created by a master account with `POST /master/admin-keys`. Paste the key alone: Swagger UI adds `Bearer `. For the `/admin` routes only',
    })
    .addSecurity(CERTIFICATE_SCHEME, {
      // OpenAPI 3.1's scheme for a TLS client certificate; Nest's types predate it.
      type: 'mutualTLS' as SecuritySchemeObject['type'],
      description:
        "The device's client certificate from enrol or renew, presented in the TLS handshake. Engine listener only",
    })
    .build();

  const document = SwaggerModule.createDocument(app, config);
  // Better Auth's OpenAPI types are looser than Nest's (e.g. optional parameter
  // names) but the generated document is valid OpenAPI 3.1.
  const authSchema =
    (await auth.api.generateOpenAPISchema()) as unknown as OpenAPIObject;
  addAuthEndpoints(document, authSchema);
  addEngineEndpoints(document, await engineDocument(config));

  SwaggerModule.setup(DOCS_PATH, app, document, { useGlobalPrefix: true });
}

// Adds Better Auth's generated endpoints under /api/v1/auth. Its default
// security schemes (API key cookie, bearer) don't match how the gateway
// authenticates (the session cookie), so they are dropped.
function addAuthEndpoints(
  document: OpenAPIObject,
  authSchema: Pick<OpenAPIObject, 'paths' | 'components'>,
): void {
  for (const [path, item] of Object.entries(authSchema.paths)) {
    if (UNUSABLE_AUTH_PATHS.includes(path)) {
      continue;
    }
    const operations = Object.fromEntries(
      Object.entries(item).map(([method, operation]) => [
        method,
        { ...operation, tags: ['auth'], security: undefined },
      ]),
    );
    document.paths[`${AUTH_PATH}${path}`] = operations;
  }
  addPkceVerifier(document.paths[`${AUTH_PATH}/one-time-token/verify`]?.post);

  document.components = {
    ...document.components,
    schemas: {
      ...document.components?.schemas,
      ...authSchema.components?.schemas,
    },
  };
}

// The desktop agent redeems its code with the PKCE verifier it made, which the
// gateway checks before Better Auth sees the body (beforeAuth in auth.ts).
function addPkceVerifier(operation: OperationObject | undefined): void {
  const schema = (
    operation?.requestBody as
      | {
          content?: Record<
            string,
            {
              schema?: {
                properties?: Record<string, unknown>;
                required?: string[];
              };
            }
          >;
        }
      | undefined
  )?.content?.['application/json']?.schema;
  if (!schema) {
    return;
  }
  schema.properties = {
    ...schema.properties,
    verifier: {
      type: 'string',
      pattern: '^[A-Za-z0-9._~-]{43,128}$',
      description:
        'The PKCE verifier the desktop agent made for this sign-in. Its SHA-256 must match the `challenge` it sent to `/auth/desktop/start`',
    },
  };
  schema.required = [...new Set([...(schema.required ?? []), 'verifier'])];
}

// The engine listener is its own Nest app (src/engine/engine-app.ts). A docs-only
// instance of it is built here, without TLS and never listening, to read its
// routes. Loaded on demand: its controllers need the database configuration.
async function engineDocument(
  config: Omit<OpenAPIObject, 'paths'>,
): Promise<OpenAPIObject> {
  const { EngineModule } = await import('./engine/engine.module.js');
  // Never `logger: false` here: Nest would apply it to the whole gateway.
  return withQuietNestApp(async (logger) => {
    const engine = await NestFactory.create<NestFastifyApplication>(
      EngineModule,
      new FastifyAdapter(),
      { logger, abortOnError: false },
    );
    engine.setGlobalPrefix(API_PREFIX);
    try {
      return SwaggerModule.createDocument(engine, config);
    } finally {
      await engine.close();
    }
  });
}

// Adds the engine listener's routes, each pointed at the engine port. A route
// served on both ports (device registration) keeps the console port's entry,
// which then lists both servers.
export function addEngineEndpoints(
  document: OpenAPIObject,
  engine: Pick<OpenAPIObject, 'paths' | 'components'>,
): void {
  const port = process.env.DEVICE_ENGINE_PORT ?? '3443';
  const engineServer: ServerObject = {
    url: 'https://{host}:{port}',
    description: 'Engine listener',
    variables: {
      host: { default: 'localhost' },
      port: { default: port },
    },
  };
  const consoleServer: ServerObject = { url: '/', description: 'Console port' };

  for (const [path, item] of Object.entries(engine.paths)) {
    const target: PathItemObject = (document.paths[path] ??= {});
    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (!operation) {
        continue;
      }
      const existing = target[method];
      if (existing) {
        existing.servers = [consoleServer, engineServer];
        existing.description = [
          existing.description,
          "Also served on the engine listener, with its session token (`Authorization: Bearer`) and its limits instead of the console port's.",
        ]
          .filter(Boolean)
          .join(' ');
        continue;
      }
      // Only the engine tag: Nest also adds one named after the controller.
      target[method] = {
        ...operation,
        tags: [ENGINE_TAG],
        servers: [engineServer],
      };
    }
  }

  document.components = {
    ...document.components,
    schemas: {
      ...engine.components?.schemas,
      ...document.components?.schemas,
    },
  };
}
