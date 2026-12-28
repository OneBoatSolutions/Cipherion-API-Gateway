# Cipherion API Gateway

A unified API gateway for the Cipherion product suite. It gives clients a single entry point, with shared authentication, rate limiting, validation and observability, and it hosts the backends of these products as modules of the same service:

| Product               | Description                                                                                                                                                                    | Status      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- |
| **Dashboard**         | Backend of the Cipherion web dashboard: profile, settings, account activity, billing/subscription                                                                              | In progress |
| **CipSeq**            | Projects, groups, invitations, devices and key management. All crypto runs in the Cipherion KMS (gRPC over TLS); CipSeq stores the wrapped keys in its own PostgreSQL database | In progress |
| **Cipherion EnQrypt** | Encryption service                                                                                                                                                             | Deferred    |
| **Zentriq**           | Zentriq service                                                                                                                                                                | Deferred    |

> **Status:** early development. The core runtime (NestJS on Fastify, environment validation, Prisma/PostgreSQL, Redis, Better Auth and Nest Observe) is set up, and the auth, Dashboard and CipSeq project endpoints are live under `/api/v1`. The rest of the Dashboard and CipSeq modules are being built.

---

## Architecture

```
                 ┌──────────────────────────────────────────┐
  Dashboard ───► │          Cipherion API Gateway           │
  API clients ─► │  Auth · Rate limit · Validation · Tracing│
                 │  ┌──────────────────┐ ┌───────────────┐  │
                 │  │ Dashboard module │ │ CipSeq module │  │ ── gRPC + TLS ──► Cipherion KMS
                 │  └──────────────────┘ └───────────────┘  │                  (all crypto)
                 └─────┬──────────────────┬────────────┬────┘
                       │                  │            │
                     Redis           PostgreSQL    PostgreSQL (CipSeq)
          (session cache,          (users, sessions, (projects, groups, keys,
           rate limits)             settings)        devices, certificates, audit)

  Device engine ──► engine listener :3443 (own TLS, pinned key, device certificates) ──► same modules
```

The console app sits behind Traefik on `PORT`. The [engine listener](#engine-listener) is a second Nest app in the same process, published directly.

**Responsibilities**

- **Authentication**: email/password sign-in through [Better Auth](https://better-auth.com). Sessions last a fixed 1 day and are never extended, because a stolen session can enrol a device certificate for as long as it lasts. The engine sends the session as `Authorization: Bearer <token>`, using the signed token from the `set-auth-token` header at sign-in. User, session and account ids are UUID v4. They are cached in Redis and also stored in PostgreSQL, which stays the source of truth: if a Redis entry is missing, the session is read from the database. Signing out removes the Redis entry, so a revoked session stops working immediately. If Redis is unreachable, auth fails closed: auth and protected routes answer `503 Service Unavailable` within about 2 seconds, and work again as soon as Redis is back.
- **Rate limiting**: counted atomically in Redis so the limits hold across instances. See [Rate limits](#rate-limits).
- **Request validation**: a global `ValidationPipe` that removes unknown fields, rejects requests containing them, and returns errors in one consistent format.
- **Configuration safety**: environment variables are checked with Joi when the app starts, so a misconfigured deployment fails immediately.
- **Observability**: tracing, metrics, logs and error tracking through [NestJS Observe](https://observe.nestjs.com).
- **Dashboard** _(in progress)_: profile, settings and account activity for the signed-in user, and paid tiers through Razorpay subscriptions for customers in India ([Billing](#billing)).
- **CipSeq** _(in progress)_: projects, groups, key rotation, in-app invitations, device registration and revocation, device certificates, and delivering keys to devices over the engine listener (available; the encrypt and decrypt response is not yet the full agreed contract). CipSeq calls the Cipherion KMS over gRPC for every crypto operation and keeps its data, including an audit event for each operation, in a separate PostgreSQL database.
- **EnQrypt and Zentriq** _(deferred)_.

## Tech stack

| Area          | Technology                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------- |
| Runtime       | Node.js 22.23.2+, TypeScript (ESM)                                                                |
| Framework     | NestJS 12 with the Fastify adapter                                                                |
| Database      | PostgreSQL, Prisma ORM 7 (`@prisma/adapter-pg` driver adapter)                                    |
| Cache         | Redis 7, `ioredis`                                                                                |
| KMS client    | gRPC with mutual TLS (`@grpc/grpc-js`), types generated from `.proto` by `ts-proto` through `buf` |
| Auth          | Better Auth with the Prisma adapter and Redis secondary storage                                   |
| Validation    | class-validator, class-transformer, Joi (environment)                                             |
| Observability | `@nestjs/observe`                                                                                 |
| API docs      | `@nestjs/swagger` (Swagger UI) with Better Auth's `openAPI()` plugin                              |
| Tooling       | Vitest, oxlint, Prettier                                                                          |

## Project structure

```
.
├── prisma/
│   ├── schema.prisma        # Auth database schema (User, Session, Account, Verification, RateLimit, UserSettings)
│   ├── migrations/          # Auth database migrations (commit every migration)
│   └── cipseq/              # CipSeq database: schema.prisma and migrations/
├── prisma7.config.ts        # Prisma config for the auth database; loads .env.dev / .env.prod / .env.test from NODE_ENV
├── prisma7.cipseq.config.ts # Prisma config for the CipSeq database
├── proto/kms/               # KMS gRPC contract copied from the KMS (v1/) and the standard grpc/health/v1 proto
├── buf.yaml, buf.gen.yaml   # buf module and ts-proto generation into src/generated/kms
├── src/
│   ├── main.ts              # Bootstrap: Fastify adapter, configureApp(), setupOpenApi(), port binding
│   ├── app.setup.ts         # configureApp(): /api/v1 prefix, CORS, global ValidationPipe
│   ├── openapi.ts           # setupOpenApi(): Swagger UI at /api/v1/docs (not in production)
│   ├── app.module.ts        # Root module: ConfigModule (Joi validation), ObserveModule, AuthModule, HealthModule
│   ├── config/env.ts        # Loads the env file before anything reads process.env
│   ├── auth.ts              # Better Auth configuration
│   ├── auth/                # AuthController (/api/v1/auth/*), global AuthGuard, @Public() / @CurrentUser(), email templates, Google/GitHub providers
│   ├── dashboard/           # Dashboard routes (/api/v1/dashboard/profile, /settings, /account-type)
│   ├── cipseq/              # CipSeq routes (projects, groups, invitations, devices), envelope jobs, access checks, audit events, device certificates, envelope delivery and metrics
│   ├── engine/              # Engine listener on :3443: TLS setup, device identity, guards, enrol/renew and encrypt/decrypt controllers
│   ├── workspace/           # GET /api/v1/workspace: everything the signed-in user is a part of
│   ├── master/              # GET /api/v1/master/metrics (platform totals and statistics) and admin API keys, for master accounts only
│   ├── admin/               # GET /api/v1/admin/metrics, with an admin API key instead of a session
│   ├── health/              # Liveness (/api/v1/health) and readiness (/api/v1/ready) endpoints
│   ├── lib/prisma.ts        # Shared pg pool and PrismaClient for the auth database
│   ├── lib/cipseq-prisma.ts # Shared pg pool and PrismaClient for the CipSeq database
│   ├── lib/database-watch.ts# Heartbeat and connection-loss logging for both pools
│   ├── lib/startup-checks.ts# Exits with 10–14 if a database, Redis, the KMS or SMTP is unreachable at startup
│   ├── lib/redis.ts         # Shared Redis client (sessions, rate limits, caching)
│   ├── lib/kms.ts           # Shared KMS gRPC client (mTLS) and its health client
│   ├── lib/mailer.ts        # Shared SMTP sender: queued, pooled, never awaited by a request
│   ├── kms/kms-call.ts      # kmsCall(): one KMS RPC with a 2 s deadline, gRPC status → HTTP error
│   └── generated/           # Generated clients: prisma/, cipseq/ (Prisma) and kms/ (gRPC). Do not edit by hand
├── scripts/                 # users:migrate-ids (one-off UUID migration)
├── docs/                    # Device certificates, TLS pins, envelope signing and environment settings
├── test/                    # End-to-end tests (helpers/ cleans up test users and makes throwaway keys)
├── .env.example             # Template for environment variables
└── package.json
```

---

## Getting started

### Prerequisites

- **Node.js** 22.23.2 or later, and npm. The engine listener needs Node's OpenSSL to be 3.5 or later, and start-up fails if it isn't
- **OpenSSL** 3.5 or later on the `PATH`, only for the e2e tests
- **PostgreSQL** 14 or later, running locally, in Docker, or hosted
- **Redis** 6.2 or later (`GETDEL` is required), running locally, in Docker, or hosted
- **Cipherion KMS** running and reachable over gRPC with mutual TLS (locally on `localhost:50051`), plus a CA certificate for the KMS and a client certificate and key for the gateway
- **An SMTP server** for verification and password reset emails. Locally, Mailpit (see [Auth endpoints](#auth-endpoints))

To run PostgreSQL, Redis and Mailpit quickly with Docker:

```bash
docker run -d --name cipherion-postgres \
  -e POSTGRES_PASSWORD=password \
  -e POSTGRES_DB=cipherion_gateway \
  -p 5432:5432 postgres:16

docker run -d --name cipherion-redis -p 6379:6379 redis:7

docker run -d --name mailpit -p 1025:1025 -p 8025:8025 axllent/mailpit
```

CipSeq has its own database. Locally it can live in the same container:

```bash
docker exec cipherion-postgres psql -U postgres -c "CREATE DATABASE cipherion_cipseq"
```

### 1. Clone and install

```bash
git clone <repository-url>
cd Cipherion-API_Gateway
npm install
```

### 2. Configure the environment

Copy the template and fill in your values:

```bash
cp .env.example .env.dev
```

The application loads its environment file in this order:

1. `.env`, if it exists
2. Otherwise `.env.prod` when `NODE_ENV=production`
3. Otherwise `.env.dev`

The Prisma CLI configs (`prisma7.config.ts`, `prisma7.cipseq.config.ts`) choose `.env.dev`, `.env.prod` or `.env.test` based on `NODE_ENV`.

See [docs/environment.md](docs/environment.md) for when each one is required, local and production values, and the two CA files that are easy to mix up.

| Variable                                   | Required                        | Default           | Description                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------ | ------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                 | No                              | `development`     | `development`, `test` or `production`                                                                                                                                                                                                                                                                                                                                                                                                          |
| `PORT`                                     | No                              | `3000`            | Port the gateway listens on (binds to `0.0.0.0`)                                                                                                                                                                                                                                                                                                                                                                                               |
| `DATABASE_URL`                             | **Yes**                         | –                 | Auth database (users, sessions, settings), e.g. `postgresql://postgres:password@localhost:5432/cipherion_gateway`                                                                                                                                                                                                                                                                                                                              |
| `CIPSEQ_DATABASE_URL`                      | **Yes**                         | –                 | CipSeq database (projects, groups, keys, devices, audit, billing), e.g. `postgresql://postgres:password@localhost:5432/cipherion_cipseq`. Must be a different database from `DATABASE_URL` when `NODE_ENV=production`                                                                                                                                                                                                                          |
| `DATABASE_POOL_MAX`                        | No                              | `10`              | Connections the auth database's pool opens (1–500). Every gateway instance opens up to this many, so all instances' pools together must fit in Postgres's `max_connections`                                                                                                                                                                                                                                                                    |
| `CIPSEQ_DATABASE_POOL_MAX`                 | No                              | `10`              | The same for the CipSeq database (1–500)                                                                                                                                                                                                                                                                                                                                                                                                       |
| `DATABASE_POOL_WAIT_MS`                    | No                              | `2000`            | How long a query waits for a free connection (100–60000 ms), for both pools. Past it, the request answers `503` with `Retry-After`                                                                                                                                                                                                                                                                                                             |
| `BETTER_AUTH_SECRET`                       | **Yes**                         | –                 | Secret used to sign sessions. Must be **at least 32 characters**                                                                                                                                                                                                                                                                                                                                                                               |
| `BETTER_AUTH_URL`                          | **Yes**                         | –                 | Public base URL of the gateway, e.g. `http://localhost:3000`                                                                                                                                                                                                                                                                                                                                                                                   |
| `AUTH_TRUSTED_ORIGINS`                     | **Yes**                         | –                 | Comma-separated list of origins allowed to call auth endpoints (for example, the dashboard URL)                                                                                                                                                                                                                                                                                                                                                |
| `DATABASE_CA_CERT`                         | No                              | –                 | Path to a PEM file of CAs to trust for **both** databases' TLS certificates, for a Postgres signed by a private CA (self-hosted, or a platform's own CA). It may hold several CAs, so a CA can be rotated by listing the old and new one together. Leave unset when a public CA signed it. The certificate and host name are always verified, and the `sslmode` in the URL is ignored while this is set (`sslmode=disable` still disables TLS) |
| `REDIS_URL`                                | **Yes**                         | –                 | Redis connection string (`redis://` or `rediss://` for TLS; `rediss://` is required when `NODE_ENV=production`), e.g. `redis://localhost:6379`                                                                                                                                                                                                                                                                                                 |
| `REDIS_CA_CERT`                            | No                              | –                 | Path to a PEM CA to trust for Redis's TLS certificate, for a self-signed one such as the local docker Redis. Only with `rediss://`; leave unset when a public CA signed it. The certificate is always verified                                                                                                                                                                                                                                 |
| `EMAIL_HOST`                               | **Yes**, except `NODE_ENV=test` | –                 | SMTP server for verification, password reset and password changed emails, e.g. `localhost` (Mailpit)                                                                                                                                                                                                                                                                                                                                           |
| `EMAIL_PORT`                               | **Yes**, except `NODE_ENV=test` | –                 | SMTP port. `465` uses TLS from the start, other ports upgrade with STARTTLS. Production requires TLS                                                                                                                                                                                                                                                                                                                                           |
| `EMAIL_USER`, `EMAIL_PASS`                 | No                              | –                 | SMTP login, both or neither (Mailpit takes none). `EMAIL_PASS` is **secret**                                                                                                                                                                                                                                                                                                                                                                   |
| `EMAIL_FROM`                               | **Yes**, except `NODE_ENV=test` | –                 | Sender of those emails, e.g. `Cipherion <no-reply@cipherion.com>`. Most providers only send as the login's own address                                                                                                                                                                                                                                                                                                                         |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | No                              | –                 | Google sign-in, on when both are set. Redirect URI: `<BETTER_AUTH_URL>/api/v1/auth/callback/google`                                                                                                                                                                                                                                                                                                                                            |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | No                              | –                 | GitHub sign-in, on when both are set. Redirect URI: `<BETTER_AUTH_URL>/api/v1/auth/callback/github`                                                                                                                                                                                                                                                                                                                                            |
| `SOCIAL_REDIRECT_BASE_URL`                 | No                              | `BETTER_AUTH_URL` | Origin Google and GitHub send the user back to. Set it to the dashboard's origin when the dashboard proxies `/api/v1/auth/*` to the gateway (otherwise sign-in fails with `state_mismatch`). The redirect URIs then become `<SOCIAL_REDIRECT_BASE_URL>/api/v1/auth/callback/google` and `/github`. No trailing slash                                                                                                                           |
| `KMS_ADDRESS`                              | **Yes**                         | –                 | Cipherion KMS gRPC address as `host:port`, e.g. `localhost:50051`                                                                                                                                                                                                                                                                                                                                                                              |
| `KMS_CA_CERT`                              | **Yes**                         | –                 | Path to the PEM CA certificate that signed the KMS server certificate                                                                                                                                                                                                                                                                                                                                                                          |
| `KMS_CLIENT_CERT`                          | **Yes**                         | –                 | Path to the gateway's PEM client certificate (mutual TLS), signed by a CA the KMS trusts                                                                                                                                                                                                                                                                                                                                                       |
| `KMS_CLIENT_KEY`                           | **Yes**                         | –                 | Path to the gateway's PEM client private key                                                                                                                                                                                                                                                                                                                                                                                                   |
| `DEVICE_ENGINE_ENABLED`                    | No                              | `false`           | Starts the engine's TLS listener. `false` closes the port, and nothing turns the certificate checks off                                                                                                                                                                                                                                                                                                                                        |
| `RATE_LIMIT_BYPASS_ALLOWED`                | No                              | `false`           | Staging only: lets an admin API key [lift every rate limit](#lifting-the-rate-limits-staging) for flood testing. Anywhere it isn't `true` (production), `PUT /admin/rate-limits` answers `403`                                                                                                                                                                                                                                                 |
| `DEVICE_ENGINE_HOST`                       | No                              | `0.0.0.0`         | Listener address (`127.0.0.1` locally)                                                                                                                                                                                                                                                                                                                                                                                                         |
| `DEVICE_ENGINE_PORT`                       | No                              | `3443`            | Listener port. Must differ from `PORT`                                                                                                                                                                                                                                                                                                                                                                                                         |
| `DEVICE_TLS_KEY`                           | When enabled                    | –                 | **Secret.** Path to the private key of the active server key                                                                                                                                                                                                                                                                                                                                                                                   |
| `DEVICE_TLS_CERT`                          | When enabled                    | –                 | Path to its certificate                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `DEVICE_TLS_PIN_FILE`                      | When enabled                    | –                 | Path to the active pin. Start-up refuses a key that doesn't match it                                                                                                                                                                                                                                                                                                                                                                           |
| `DEVICE_CA_BUNDLE`                         | When enabled                    | –                 | Path to the device CAs (`device-ca-trust.pem`), holding every CA currently in a slot. Not the same file as `KMS_CA_CERT`                                                                                                                                                                                                                                                                                                                       |
| `MASTER_EMAILS`                            | No                              | –                 | The first master accounts, comma-separated, e.g. `you@cipherion.com,ops@cipherion.com`. Used only when the `masterAccount` table is empty at startup; after that masters are added and removed with `/admin/masters`, and edits here do nothing. The old `MASTER_EMAIL` is refused at startup                                                                                                                                                  |
| `FREE_PLAN_MAX_PROJECTS`                   | No                              | `1`               | The free plan's first value: projects a non-master user can be admin of (deleted ones don't count). Used only when the free plan row is created; after that it's edited with `PATCH /admin/billing/plans/:planId`                                                                                                                                                                                                                              |
| `FREE_PLAN_MAX_GROUPS_PER_PROJECT`         | No                              | `2`               | The free plan's first value: live groups per project of a non-master admin. Used only when the free plan row is created; after that it's edited with `PATCH /admin/billing/plans/:planId`                                                                                                                                                                                                                                                      |
| `FREE_PLAN_MAX_PEOPLE_PER_GROUP`           | No                              | `3`               | The free plan's first value: members besides the project admin plus open invitations, per group of a non-master admin. Used only when the free plan row is created; after that it's edited with `PATCH /admin/billing/plans/:planId`                                                                                                                                                                                                           |
| `FREE_PLAN_MAX_DEVICES`                    | No                              | `1`               | The free plan's first value: active devices per non-master user (revoked ones don't count). Used only when the free plan row is created; after that it's edited with `PATCH /admin/billing/plans/:planId`                                                                                                                                                                                                                                      |
| `FREE_PLAN_MAX_ENCRYPTIONS_PER_MONTH`      | No                              | `500`             | The free plan's first value: encryptions per non-master user per calendar month (UTC). Used only when the free plan row is created; after that it's edited with `PATCH /admin/billing/plans/:planId`                                                                                                                                                                                                                                           |
| `FREE_PLAN_MAX_DECRYPTIONS_PER_MONTH`      | No                              | `500`             | The free plan's first value: decryptions per non-master user per calendar month (UTC), counted apart from encryptions. Used only when the free plan row is created; after that it's edited with `PATCH /admin/billing/plans/:planId`                                                                                                                                                                                                           |
| `RAZORPAY_KEY_ID`                          | No                              | –                 | Razorpay key id for [billing](#billing), `rzp_test_…` or `rzp_live_…`. Public: Checkout gets it. All three `RAZORPAY_*` or none; without them billing answers `503`                                                                                                                                                                                                                                                                            |
| `RAZORPAY_KEY_SECRET`                      | No                              | –                 | Razorpay key secret. Signs the API calls and checks Checkout's signature                                                                                                                                                                                                                                                                                                                                                                       |
| `RAZORPAY_WEBHOOK_SECRET`                  | No                              | –                 | The secret set on the Razorpay webhook, at least 8 characters                                                                                                                                                                                                                                                                                                                                                                                  |
| `RENEWAL_NOTICE_DAYS`                      | No                              | `7`               | Company plans: days before a period ends that the next period's invoice is issued (1 to 30)                                                                                                                                                                                                                                                                                                                                                    |
| `SKIP_MIGRATIONS`                          | No                              | `false`           | `true` stops the container entrypoint from applying migrations, when a release job runs them instead                                                                                                                                                                                                                                                                                                                                           |
| `MIGRATE_ATTEMPTS`                         | No                              | `5`               | Tries per database for the entrypoint's migrations, while the database is still starting                                                                                                                                                                                                                                                                                                                                                       |
| `MIGRATE_RETRY_SECONDS`                    | No                              | `5`               | Seconds between those tries                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `OBSERVE_APP_KEY`                          | No                              | –                 | NestJS Observe app key                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `OBSERVE_APP_SECRET`                       | No                              | –                 | NestJS Observe app secret                                                                                                                                                                                                                                                                                                                                                                                                                      |

To generate a strong `BETTER_AUTH_SECRET`:

```bash
openssl rand -base64 32
# or
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Example `.env.dev`:

```env
NODE_ENV=development
PORT=3000

DATABASE_URL=postgresql://postgres:password@localhost:5432/cipherion_gateway
CIPSEQ_DATABASE_URL=postgresql://postgres:password@localhost:5432/cipherion_cipseq

BETTER_AUTH_SECRET=replace-with-a-random-string-of-at-least-32-chars
BETTER_AUTH_URL=http://localhost:3000
AUTH_TRUSTED_ORIGINS="http://localhost:3000,http://localhost:5173"

REDIS_URL=redis://localhost:6379

EMAIL_HOST=localhost
EMAIL_PORT=1025
EMAIL_FROM="Cipherion <no-reply@cipherion.local>"

KMS_ADDRESS=localhost:50051
KMS_CA_CERT=/home/you/.cipherion/kms-tls/ca.crt
KMS_CLIENT_CERT=/home/you/.cipherion/kms-tls/gateway.crt
KMS_CLIENT_KEY=/home/you/.cipherion/kms-tls/gateway.key
```

> Never commit `.env`, `.env.dev` or `.env.prod`. Only `.env.example` belongs in version control.

### 3. Set up the databases

There are two Prisma setups, one per database. Every Prisma command needs `--config` to pick one:

| Database                       | Config                     | Schema                        | Client                 |
| ------------------------------ | -------------------------- | ----------------------------- | ---------------------- |
| Auth (`DATABASE_URL`)          | `prisma7.config.ts`        | `prisma/schema.prisma`        | `src/generated/prisma` |
| CipSeq (`CIPSEQ_DATABASE_URL`) | `prisma7.cipseq.config.ts` | `prisma/cipseq/schema.prisma` | `src/generated/cipseq` |

```bash
# Generate both Prisma Clients
npm run db:generate

# Apply migrations (development)
npm run db:migrate          # auth database
npm run db:migrate:cipseq   # CipSeq database

# Create a new migration after changing a schema
npx prisma migrate dev --name <name> --config prisma7.config.ts
npx prisma migrate dev --name <name> --config prisma7.cipseq.config.ts
```

Optionally, open Prisma Studio to browse the data. Each database gets its own port, so both can run at once:

```bash
npm run db:studio          # auth database, http://localhost:5555
npm run db:studio:cipseq   # CipSeq database, http://localhost:5556
```

### 4. Connect to the KMS

CipSeq delegates every crypto operation to the Cipherion KMS over gRPC with **mutual TLS**: the gateway verifies the KMS certificate against `KMS_CA_CERT` and presents its own certificate (`KMS_CLIENT_CERT` / `KMS_CLIENT_KEY`). There is no plaintext mode.

The contract lives in `proto/kms/v1/prototypeBufferV1.proto`, copied from the KMS. When the KMS contract changes, copy the new `.proto` over it and regenerate the typed client into `src/generated/kms`:

```bash
npm run proto:generate
```

The gateway calls the KMS through `kmsCall()` (`src/kms/kms-call.ts`):

- **Deadline:** every call has a 2-second deadline.
- **No retries:** creating or rotating keys twice isn't safe.
- **Error mapping:**

  | gRPC status from the KMS                                                                               | HTTP status |
  | ------------------------------------------------------------------------------------------------------ | ----------- |
  | `UNAVAILABLE`, `DEADLINE_EXCEEDED`                                                                     | `503`       |
  | `INVALID_ARGUMENT`, `FAILED_PRECONDITION`                                                              | `400`       |
  | `NOT_FOUND`                                                                                            | `404`       |
  | `ALREADY_EXISTS`                                                                                       | `409`       |
  | `PERMISSION_DENIED` from an RPC listed in `PASSPHRASE_CHECKING_METHODS` (project rotation, group keys) | `403`       |
  | anything else                                                                                          | `502`       |

- **No leaks:** clients get a generic message; the gRPC details go only to the `[KMS]` log. Request data, which includes passphrases, is never logged.

The gateway connects to the KMS at startup and keeps the connection open. Like Redis, a lost connection is logged once with its reason and once when it is back:

```
ERROR [KMS] Connection lost, reconnecting: ECONNREFUSED
LOG   [KMS] Connection restored
```

`ECONNRESET` or `TLS: tlsv1 alert unknown ca` usually means the KMS doesn't trust the gateway's client certificate.

### 5. Startup checks and connection logs

Before Nest starts, the gateway checks every dependency at once, each with a 5-second timeout:

- `SELECT 1` on both databases
- `PING` to Redis
- a `grpc.health.v1` check that the KMS answers `SERVING`
- a login to the SMTP server, which sends nothing

If any fails, it logs each failure and why, then **exits with that dependency's code**, so Docker, Kubernetes or systemd treat it as a failed start and you can tell which one it was:

| Exit code | Unreachable                                                                                           |
| --------- | ----------------------------------------------------------------------------------------------------- |
| `10`      | Auth database                                                                                         |
| `11`      | CipSeq database                                                                                       |
| `12`      | Redis                                                                                                 |
| `13`      | KMS                                                                                                   |
| `14`      | SMTP server                                                                                           |
| `1`       | Not a dependency: invalid configuration, such as a failed env validation or an unreadable certificate |

When several fail, every one is logged and the lowest code is used.

```
LOG   [Startup] Connected to the auth database, the CipSeq database, Redis, the KMS and the SMTP server
ERROR [Startup] Can't connect to Redis (localhost:6380): ECONNREFUSED
ERROR [Startup] Can't connect to the SMTP server (smtp.example.com:587): ETIMEDOUT
ERROR [Startup] Exiting: can't reach Redis and the SMTP server
```

Only host, port and path are logged, never a user or password. In tests (`NODE_ENV=test`) there's no SMTP server, so it isn't checked.

While the gateway runs, each dependency logs **one** error when its connection is lost, with the reason, and **one** line when it's back:

| Dependency      | Log context        | How it's watched                        | Example reason                                                              |
| --------------- | ------------------ | --------------------------------------- | --------------------------------------------------------------------------- |
| Auth database   | `[Database]`       | `SELECT 1` every 5 s                    | `ECONNREFUSED`, `57P01 terminating connection due to administrator command` |
| CipSeq database | `[CipSeqDatabase]` | `SELECT 1` every 5 s                    | same as above                                                               |
| Redis           | `[Redis]`          | the client's connection events          | `ECONNREFUSED`, `SELF_SIGNED_CERT_IN_CHAIN`                                 |
| KMS             | `[KMS]`            | the gRPC channel's state                | `ECONNREFUSED`, `TLS: tlsv1 alert unknown ca`                               |
| SMTP server     | `[Mailer]`         | a login every 60 s, and any failed send | `ESOCKET`, `ETIMEDOUT`, `EAUTH`                                             |

```
ERROR [Database] Connection lost, reconnecting: ECONNREFUSED
LOG   [Database] Connection restored
LOG   [Mailer] Connection restored (3 emails not sent during the outage)
```

During an SMTP outage, failed emails aren't logged one by one. The restored line gives the count. `/ready` reports outages in its response but doesn't log them.

**System events.** Every startup connection, lost connection and restored connection is also written to the `systemEvent` table in the auth database. Each row has:

- the service and the event (`CONNECTION_ESTABLISHED`, `CONNECTION_LOST` or `CONNECTION_RESTORED`)
- the reason, for a lost connection
- the gateway instance (`hostname:pid`)
- `occurredAt`, when it happened

Rows are written from an in-memory queue, so an outage of the auth database itself is recorded once it's back. The queue holds at most 1,000 events. These rows are kept apart from the user audit trail in CipSeq's `auditEvent`.

### 6. Run the gateway

```bash
# development
npm run start

# watch mode (recommended for local work)
npm run start:dev

# debug mode with watch
npm run start:debug
```

The gateway starts on `http://localhost:3000` (or on `PORT` if set). Every route is served under the `/api/v1` prefix. To check that it is running:

```bash
curl http://localhost:3000/api/v1
curl http://localhost:3000/api/v1/ready   # also checks PostgreSQL and Redis
```

The API documentation is at http://localhost:3000/api/v1/docs.

---

## Scripts

| Command                                          | Description                                                                                                                                                                                                                                    |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run start`                                  | Start the app                                                                                                                                                                                                                                  |
| `npm run start:dev`                              | Start in watch mode                                                                                                                                                                                                                            |
| `npm run start:debug`                            | Start in debug mode with watch                                                                                                                                                                                                                 |
| `npm run build`                                  | Compile to `dist/`                                                                                                                                                                                                                             |
| `npm run start:prod`                             | Run the compiled build (`node dist/main`)                                                                                                                                                                                                      |
| `npm run lint`                                   | Lint `src/` and `test/` with oxlint (type-aware)                                                                                                                                                                                               |
| `npm run format`                                 | Format code with Prettier                                                                                                                                                                                                                      |
| `npm run test`                                   | Run unit tests (Vitest)                                                                                                                                                                                                                        |
| `npm run test:watch`                             | Run unit tests in watch mode                                                                                                                                                                                                                   |
| `npm run test:cov`                               | Run unit tests with coverage                                                                                                                                                                                                                   |
| `npm run test:e2e`                               | Run end-to-end tests (needs both databases, Redis and the KMS running locally)                                                                                                                                                                 |
| `npm run proto:generate`                         | Regenerate the typed KMS gRPC client from `proto/kms` into `src/generated/kms`                                                                                                                                                                 |
| `npm run users:migrate-ids`                      | One-off: gives users created before UUID ids a UUID v4, in both databases, and signs them out. Dry run by default; `-- --apply` makes the change. Stop the gateway and back up both databases first. Safe to rerun, and resumes if interrupted |
| `npm run admin-keys -- create`, `list`, `revoke` | Creates, lists and revokes [admin API keys](#admin-api-keys), the only way to manage them. Runs the built code (`dist/`), so run `npm run build` first locally                                                                                 |

## API documentation

Outside production, the gateway serves an OpenAPI 3.1 document:

| Path                | Description                                                         |
| ------------------- | ------------------------------------------------------------------- |
| `/api/v1/docs`      | Swagger UI                                                          |
| `/api/v1/docs-json` | The OpenAPI document as JSON (for Postman, client generators, etc.) |

The document combines the gateway's own controllers with every Better Auth endpoint, generated by Better Auth's `openAPI()` plugin and listed under `/api/v1/auth` with the `auth` tag. The docs routes need no session.

- **Auth:** Better Auth routes that can't work with this configuration are left out (`/change-email`, `/delete-user` and its callback, `/reset-password/{token}`, `/one-time-token/generate`, and `DISABLED_AUTH_PATHS`). `/one-time-token/verify` lists the PKCE `verifier` the gateway requires, and the desktop sign-in routes (`/auth/desktop/*`) are listed too.
- **Admin routes:** `/admin/*` uses the `adminKey` security scheme (a bearer token). Click **Authorize** and paste the admin API key alone; Swagger UI adds `Bearer `.
- **Engine listener:** its routes are listed under the `engine` tag, each pointed at the engine port (`https://{host}:{port}`, editable in Swagger UI), with every optional field and the `495`, `429` and `503` answers. They use two security schemes: `session` (the bearer token) and `deviceCertificate` (OpenAPI 3.1 `mutualTLS`). Device registration is served on both ports and lists both servers. The engine port itself serves no docs: `src/openapi.ts` reads the routes from a docs-only instance of `EngineModule` that never listens. A new engine route takes `EngineRoute()` (`src/engine/engine-docs.ts`).

**In production (`NODE_ENV=production`) the docs are not served**, and the Better Auth `openAPI()` plugin isn't registered, so `/api/v1/docs`, `/api/v1/docs-json` and `/api/v1/auth/open-api/generate-schema` all return `404`. This keeps the full API surface from being advertised publicly.

When you add a route, document it with `@nestjs/swagger` decorators. Declare response shapes as classes with `@ApiProperty()` (see `src/health/health.dto.ts`), and mark routes that need a session with `@ApiCookieAuth()`:

```ts
@ApiTags('example')
@Controller('example')
export class ExampleController {
  @ApiCookieAuth()
  @ApiOkResponse({ type: ProfileResponse })
  @Get('me')
  me(@CurrentUser() user: AuthUser): ProfileResponse {
    /* … */
  }
}
```

## Auth endpoints

Better Auth is mounted at `/api/v1/auth/*`. Sessions are returned as cookies, and browsers can only call these endpoints from an origin listed in `AUTH_TRUSTED_ORIGINS` (CORS with credentials). Better Auth also checks the `Origin` header of state-changing requests against that list, so the curl examples below send one.

| Method | Path                                            | Description                                                                                                                                                                                                                                                                                                        |
| ------ | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST` | `/api/v1/auth/sign-up/email`                    | Create an account (`name`, `email`, `password`). Returns no session; emails a 6-digit verification code                                                                                                                                                                                                            |
| `POST` | `/api/v1/auth/email-otp/verify-email`           | Verify the address (`email`, `otp`). Returns `{ status: true, token: null, user }` and creates no session. 5 per minute per IP                                                                                                                                                                                     |
| `POST` | `/api/v1/auth/email-otp/send-verification-otp`  | Send a new code (`email`, `type: "email-verification"`; any other `type` answers `400`). Answers the same whether or not the account exists. 3 per minute per IP                                                                                                                                                   |
| `POST` | `/api/v1/auth/sign-in/email`                    | Sign in (`email`, `password`) and receive the session cookie. `403` `EMAIL_NOT_VERIFIED` until verified, which also sends a new code                                                                                                                                                                               |
| `POST` | `/api/v1/auth/email-otp/request-password-reset` | Email a reset code (`email`). Answers the same whether or not the account exists. 3 per minute per IP                                                                                                                                                                                                              |
| `POST` | `/api/v1/auth/email-otp/reset-password`         | Set the new password (`email`, `otp`, `password`). Works once; ends every session and marks the email verified. 5 per minute per IP                                                                                                                                                                                |
| `POST` | `/api/v1/auth/change-password`                  | Signed in: `currentPassword`, `newPassword`. Always signs out every other session, keeps this one with a fresh cookie, and emails the owner                                                                                                                                                                        |
| `POST` | `/api/v1/auth/sign-in/social`                   | `provider` (`google` or `github`), `callbackURL`, optional `errorCallbackURL`. Returns `{ url }` for the browser; `404` if that provider isn't configured                                                                                                                                                          |
| `GET`  | `/api/v1/auth/callback/:provider`               | Where Google or GitHub send the user back. Sets the session cookie and redirects to `callbackURL`. `504` after 10 seconds                                                                                                                                                                                          |
| `GET`  | `/api/v1/auth/desktop/start`                    | Opened by the CipSeQ desktop agent in the browser: `provider`, `port` (1024–65535), `state`, `challenge` (S256), `challenge_method=S256`. Keeps the flow in Redis for 10 minutes and redirects to `/desktop/begin`. A malformed link or an unconfigured provider answers a `400` page; 20 starts per minute per IP |
| `GET`  | `/api/v1/auth/desktop/begin`                    | `flow`. On `SOCIAL_REDIRECT_BASE_URL` (else `BETTER_AUTH_URL`): sets the OAuth state cookie and redirects to Google or GitHub. Once per flow                                                                                                                                                                       |
| `GET`  | `/api/v1/auth/desktop/finish`                   | Where the provider sign-in ends. Takes the flow once, makes a one-time code for a session newer than the flow, clears the browser's session cookie, and redirects to `http://127.0.0.1:<port>/callback?code=…&state=…` (or `error=…`)                                                                              |
| `POST` | `/api/v1/auth/one-time-token/verify`            | The agent redeems the code: `token`, `verifier` (PKCE). Returns `{ session, user }` and the signed token in `set-auth-token`. Each code works once, for 3 minutes, only with its verifier; 10 per minute per IP. Codes can't be made over HTTP (`/one-time-token/generate` answers `400`)                          |
| `GET`  | `/api/v1/auth/get-session`                      | Current user and session, or `null`                                                                                                                                                                                                                                                                                |
| `POST` | `/api/v1/auth/sign-out`                         | End the current session                                                                                                                                                                                                                                                                                            |

`callbackURL` and `errorCallbackURL` are the frontend's own pages. Their origin must be in `AUTH_TRUSTED_ORIGINS`, or the request answers `403`.

**Rules worth knowing**

- Emails carry a 6-digit code, never a link. A code lasts 10 minutes, works once, and only the latest one sent works. After 3 wrong tries it's deleted (`403` `TOO_MANY_ATTEMPTS`) and a new one must be requested. Other refusals are `400` with `INVALID_OTP` or `OTP_EXPIRED`.
- A code never creates a session: after verifying, the user signs in with their password.
- Only a keyed hash (HMAC with `BETTER_AUTH_SECRET`) of each code is stored, in Redis.
- The link routes (`/verify-email`, `/send-verification-email`, `/request-password-reset`, `/reset-password`) and the email OTP routes Cipherion doesn't use (`/sign-in/email-otp`, `/forget-password/email-otp`, `/email-otp/check-verification-otp`, email change) answer `404`.
- Google or GitHub sign-in joins an existing account only if its email is verified. Otherwise it fails with `account_not_linked`, and the user verifies first (by signing in with the password, or with a reset).
- Someone who registered with Google or GitHub has no password, so change password answers `400` `CREDENTIAL_ACCOUNT_NOT_FOUND`. A password reset sets one.
- Signing up with an email that already has an account answers like a new sign-up, creates nothing and changes nothing.
- Desktop agent sign-in (OAuth for native apps, RFC 8252, with PKCE): the code reaches the agent through the browser, so it's bound to the agent's PKCE challenge and stored only as a keyed hash; a code read from the browser history can't be redeemed. Google and GitHub need no extra redirect URI for it: the provider still returns to `/api/v1/auth/callback/<provider>`. See `src/auth/desktop-sign-in.ts`.
- Emails are queued and sent in the background, so no request waits on the mail server, and a failure is only logged.

**Email locally:** [Mailpit](https://mailpit.axllent.org) catches every email, with an inbox at http://localhost:8025 and no login:

```bash
docker run -d --name mailpit -p 1025:1025 -p 8025:8025 axllent/mailpit
```

with `EMAIL_HOST=localhost` and `EMAIL_PORT=1025`.

**Google and GitHub:** create an OAuth app with each, with the redirect URI `<BETTER_AUTH_URL>/api/v1/auth/callback/google` (or `/github`), and set both of its variables.

```bash
# sign up; the verification code arrives by email (Mailpit locally)
curl -X POST http://localhost:3000/api/v1/auth/sign-up/email \
  -H 'Content-Type: application/json' -H 'Origin: http://localhost:3000' \
  -d '{"name":"Jane","email":"jane@example.com","password":"a-strong-password"}'

# verify with the code from the email
curl -X POST http://localhost:3000/api/v1/auth/email-otp/verify-email \
  -H 'Content-Type: application/json' -H 'Origin: http://localhost:3000' \
  -d '{"email":"jane@example.com","otp":"123456"}'

# then sign in and store the session cookie
curl -X POST http://localhost:3000/api/v1/auth/sign-in/email -c cookies.txt \
  -H 'Content-Type: application/json' -H 'Origin: http://localhost:3000' \
  -d '{"email":"jane@example.com","password":"a-strong-password"}'

# read the session with the stored cookie
curl http://localhost:3000/api/v1/auth/get-session -b cookies.txt
```

The e2e tests (`npm run test:e2e`) exercise these endpoints against the `.env.dev` database and Redis, and delete the test user and its cached sessions afterwards. They never send email: `test/setup-e2e.ts` replaces the mailer, and tests read the codes from its calls. Tests that only need a signed-in user use `signUpVerified()` from `test/helpers/users.ts`.

> **Always delete users and revoke sessions through Better Auth** (`auth.api.*`), never with raw Prisma. Better Auth also removes the cached copy from Redis. A session deleted only from PostgreSQL stays valid in Redis until its TTL (up to 1 day) runs out.

## Health checks

Both endpoints are public, so load balancers and orchestrators can call them without a session.

| Method | Path             | Description                                                                                                                                                                                                                                             |
| ------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/api/v1/health` | Liveness: `200 {"status":"ok"}` whenever the process is running. It never checks dependencies, so a database or Redis outage doesn't get healthy instances restarted.                                                                                   |
| `GET`  | `/api/v1/ready`  | Readiness: checks the auth database and the CipSeq database (`SELECT 1`), Redis (`PING`) and the KMS (`grpc.health.v1.Health/Check` must answer `SERVING`) together. `200` when all four answer; `503` when any is down or takes longer than 2 seconds. |

```json
// GET /api/v1/ready while Redis is down → 503
{
  "status": "error",
  "checks": { "database": "up", "cipseq": "up", "redis": "down", "kms": "up" }
}
```

The response only says `up` or `down` for each dependency, never error details.

## Dashboard

Routes for the signed-in user's dashboard. They need the session cookie.

| Method  | Path                             | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`   | `/api/v1/dashboard/profile`      | The user's `id`, `name`, `email`, `emailVerified`, `image` and `createdAt` from the session, plus `accountType`, `companyName` and `phoneNumber`.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `PATCH` | `/api/v1/dashboard/profile`      | Changes the `name` (1–100 characters), the `image` link (an `https` URL of at most 2048 characters, or `null` to remove it) and/or the `phoneNumber` (international format such as `+919876543210`, or `null` to remove it). Name and image go through Better Auth, so the user cached with the session in Redis is refreshed too; the phone number is stored on its own (`userContact`), never logged, and audited as `account.phone_set` / `account.phone_removed` without the number. The free plan needs no phone number; paying for a plan does. Other fields return `400`. |
| `GET`   | `/api/v1/dashboard/settings`     | The user's settings. A user who has never saved settings gets the defaults: `{"timezone":"UTC","locale":"en","securityAlerts":true}`.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `PATCH` | `/api/v1/dashboard/settings`     | Updates only the fields sent: `timezone` (IANA, e.g. `Asia/Kolkata`), `locale` (BCP 47, e.g. `en-IN`) and `securityAlerts` (in-app alerts for security events). Invalid values or unknown fields return `400`.                                                                                                                                                                                                                                                                                                                                                                   |
| `GET`   | `/api/v1/dashboard/account-type` | `{ accountType, companyName, chosenAt }`: `INDIVIDUAL` or `COMPANY`, used later to choose a subscription tier. All `null` until chosen.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `PUT`   | `/api/v1/dashboard/account-type` | Chooses the type once: `{"accountType":"INDIVIDUAL"}` or `{"accountType":"COMPANY","companyName":"Acme Labs"}` (1–200 characters, refused for an individual). The same type again answers `200` and renames a company; a different type answers `409`, and support changes it by hand.                                                                                                                                                                                                                                                                                           |

Profile and settings responses also carry `accountType` and `companyName` (both `null` until chosen), and `/workspace` has them once as `account`. Settings can't change them: `PATCH /dashboard/settings` with `accountType` answers `400`.

Choosing the type writes an `account.type_set` audit row (`{ accountType }`), and renaming a company writes `account.company_renamed` (`{ changed: ["companyName"] }`). Both go in CipSeq's `auditEvent` with no project. Sending the same values again, or a refused change, writes nothing. The account type is in the auth database and the audit trail in the CipSeq database, so the audit row is written after the change commits. If that write fails, it's logged with the user id and the request still succeeds.

The password is changed through Better Auth's `/api/v1/auth/change-password` (see [Auth endpoints](#auth-endpoints)). Changing the email address isn't available yet.

The profile image is only a link (`user.image`): the gateway stores it and returns it in the profile, the workspace `profile` and each workspace group member's `image`, and the frontend loads the image. The gateway never fetches it. It must be an `https` URL without credentials, at most 2048 characters (`src/lib/profile-image.ts`), set through `PATCH /dashboard/profile` or Better Auth's `/api/v1/auth/update-user`; `/sign-up/email` refuses it. Note for the frontend: an image link that other members see makes their browsers contact its host, which learns their IP address.

## Workspace

`GET /api/v1/workspace` returns everything the signed-in user is a part of in one read, for sign-in and page load. Writes return the changed object, so a client doesn't need to reload it after each one.

```json
{
  "profile": {
    "id": "...",
    "name": "Ada Lovelace",
    "email": "ada@cipherion.com",
    "emailVerified": true,
    "createdAt": "..."
  },
  "settings": { "timezone": "UTC", "locale": "en", "securityAlerts": true },
  "account": {
    "accountType": "COMPANY",
    "companyName": "Acme Labs",
    "limits": {
      "plan": {
        "code": "free",
        "name": "Free",
        "status": null,
        "currentPeriodEnd": null,
        "cancelAtPeriodEnd": false
      },
      "projects": { "max": 1, "used": 1 },
      "groupsPerProject": 2,
      "peoplePerGroup": 3,
      "devices": { "max": 1, "used": 1 },
      "encryptions": {
        "max": 500,
        "used": 12,
        "resetsAt": "2026-12-01T00:00:00.000Z"
      },
      "decryptions": {
        "max": 500,
        "used": 30,
        "resetsAt": "2026-12-01T00:00:00.000Z"
      }
    }
  },
  "projects": [
    {
      "id": "...",
      "name": "Payments",
      "description": "...",
      "role": "ADMIN",
      "keyVersion": 2,
      "createdAt": "...",
      "updatedAt": "...",
      "groups": [
        {
          "id": "...",
          "projectId": "...",
          "name": "Finance",
          "description": "...",
          "role": "ADMIN",
          "gdekVersion": 3,
          "createdAt": "...",
          "updatedAt": "...",
          "members": [
            {
              "userId": "...",
              "name": "Ada Lovelace",
              "email": "ada@cipherion.com",
              "role": "ADMIN",
              "createdAt": "..."
            }
          ],
          "pendingInvitations": [
            {
              "id": "...",
              "projectId": "...",
              "groupId": "...",
              "inviteeEmail": "grace@cipherion.com",
              "status": "PENDING_APPROVAL",
              "invitedByUserId": "...",
              "createdAt": "..."
            }
          ],
          "devices": [
            {
              "deviceId": "dvc_...",
              "name": "Work laptop",
              "userId": "...",
              "status": "APPROVED",
              "approvedAt": "...",
              "latestEnvelopeVersion": 3
            }
          ]
        }
      ]
    }
  ],
  "devices": [
    {
      "id": "dvc_...",
      "name": "Work laptop",
      "status": "ACTIVE",
      "createdAt": "...",
      "revokedAt": null,
      "groups": [
        {
          "projectId": "...",
          "groupId": "...",
          "groupName": "Finance",
          "status": "APPROVED",
          "approvedAt": "...",
          "revokedAt": null
        }
      ]
    }
  ],
  "notifications": [
    {
      "type": "INVITATION_APPROVAL",
      "id": "...",
      "projectId": "...",
      "projectName": "Payments",
      "groupId": "...",
      "groupName": "Finance",
      "inviteeEmail": "grace@cipherion.com",
      "invitedByName": "Linus Torvalds",
      "createdAt": "..."
    }
  ]
}
```

- **Who sees what:** a project's admin gets all its groups and their members. Anyone else gets only the projects where they're in a live group, those groups and those groups' members.
- **Keys:** only the current version numbers. Wrapped keys, salts and envelopes are never returned.
- **Members:** `name` and `email` come from the auth database, and are `null` if the account no longer exists.
- **Notifications:** things for the user to act on or know about, newest first. The `id` is the invitation, device or group it's about.

  | `type`                      | Who gets it                                                                  | Extra fields                                                                                                                                           | Goes away when                                                          |
  | --------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
  | `INVITATION_RECEIVED`       | The invitee, by signed-in email                                              | `invitedByName`                                                                                                                                        | They answer it                                                          |
  | `INVITATION_APPROVAL`       | Project admin                                                                | `inviteeEmail`, `invitedByName`                                                                                                                        | It's handled                                                            |
  | `DEVICE_APPROVAL`           | Project admin                                                                | `deviceId`, `deviceName`, `deviceUserName`, `groups`                                                                                                   | It's handled                                                            |
  | `ENVELOPES_IN_PROGRESS`     | Project admin                                                                | `jobKind`, `missingCount`                                                                                                                              | The job ends                                                            |
  | `ENVELOPES_MISSING`         | Project admin                                                                | `jobKind`, `failureReason`, `missingCount`                                                                                                             | The admin resumes it and nothing is missing                             |
  | `ENVELOPES_COMPLETED`       | Project admin                                                                | `jobKind`, `envelopeCount`                                                                                                                             | The admin dismisses it                                                  |
  | `DEVICE_CERTIFICATE_ISSUED` | The device's owner                                                           | `deviceId`, `deviceName`, `certificateOperation`, `serialNumber`                                                                                       | They dismiss it                                                         |
  | `ACCESS_REFUSED`            | Project admin and acting admin of the group; the owner of a removed device   | `refusalReason`, `deviceId`, `deviceName`, `deviceOs`, `deviceUserName`, `attemptCount`, `lastAttemptAt`; the group's fields except on the owner's own | They dismiss it ([refused access](#refused-access))                     |
  | `DEVICE_LOST`               | Project admin and acting admin of each group a device deleted as lost was in | `refusalReason`, `deviceId`, `deviceName`, `deviceOs`, `deviceUserName`                                                                                | They dismiss it, or it becomes `ACCESS_REFUSED` when the device is used |
  | `KEY_ROTATION_RECOMMENDED`  | Project admin                                                                | `deviceId`, `deviceName`, `deviceOs`, `deviceUserName`, `keyVersion`, `rotationReason`                                                                 | The group's key is rotated past `keyVersion`, or the admin dismisses it |
  | `TERMS_ACCEPTANCE_REQUIRED` | Anyone who hasn't accepted the current Terms and Conditions                  | `id` (the version), `termsVersion`, `acceptBy`; `createdAt` is when it was published                                                                   | They accept it ([Terms and Conditions](#terms-and-conditions))          |

- **Pending lists:** `pendingInvitations` and a group's `devices` are filled for the project admin and acting admins, and empty for everyone else.
- **Limits:** `account.limits` gives the [free-plan](#free-plan-and-master-accounts) maximums and what the user has used, so the client can disable an action before it's refused. People per group aren't repeated: count a group's `members` (besides the admin) and `pendingInvitations`. Users are never told master accounts exist: the `master` field is only there for a master, as `true`, with every `max` `null` and a plan of `unlimited` ("Unlimited"), also in `GET /dashboard/billing` (`ownPlanLimits()`, `src/cipseq/plan-limits.ts`).
- **Errors:** `401` without a session, and `503` if any query fails, so a client never shows a partial workspace as complete. The cause goes to the `[Workspace]` log.
- **Cost:** each call runs several database queries (about 20 SQL statements when measured), so call it on sign-in and page load, and only poll it while a job is in progress. There's no pagination yet.

## CipSeq projects

Routes under `/api/v1/cipseq/projects`. They need the session cookie. The KMS does all the crypto, and the gateway stores the wrapped keys it returns.

| Method   | Path                          | Who            | Description                                                                                                                                                                                                                                                                                                            |
| -------- | ----------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST`   | `/`                           | Signed-in user | Creates a project from `name` (1–100 characters) and `description` (1–500 characters). The caller becomes its one admin. Answers `201`.                                                                                                                                                                                |
| `POST`   | `/:id/initialize`             | Admin          | Sets the project's `passphrase` (12–256 characters) and creates key version 1. Answers `409` if it is already initialised.                                                                                                                                                                                             |
| `POST`   | `/:id/rotate`                 | Admin          | Changes the passphrase from `currentPassphrase` to `newPassphrase` (12–256 characters, different from the current one) and moves to the next key version. Answers `200` with the project, `403` for a wrong current passphrase, and `409` if the project isn't initialised or another rotation got there first.        |
| `GET`    | `/`                           | Signed-in user | The caller's projects, newest first.                                                                                                                                                                                                                                                                                   |
| `GET`    | `/:id`                        | Member         | One project.                                                                                                                                                                                                                                                                                                           |
| `PATCH`  | `/:id`                        | Admin          | Updates only the fields sent: `name` and `description`.                                                                                                                                                                                                                                                                |
| `POST`   | `/:id/archive`                | Admin          | Archives it, answering `204`. Everything stays, but members lose access and engines get no envelopes until it's un-archived. `409` if it's already archived.                                                                                                                                                           |
| `POST`   | `/:id/unarchive`              | Admin          | Brings it back as it was, answering `204`. Checks the free plan again (`403` `PLAN_LIMIT_REACHED`), because archived projects don't count. `409` if it isn't archived.                                                                                                                                                 |
| `DELETE` | `/:id`                        | Admin          | **Permanent**, answering `204`. Needs `{ "confirmName": "<exact current name>" }` (`400` otherwise). Destroys the wrapped keys of the project and all its groups, so nothing encrypted in it can be decrypted again; works on live and archived projects. `409` while an envelope job is running in one of its groups. |
| `POST`   | `/:id/members/:userId/revoke` | Admin          | Removes someone from every group in the project and soft deletes all their envelopes there, answering `204`. No passphrase or key change.                                                                                                                                                                              |

Every project response has this shape. `role` is the caller's role, `keyVersion` is `null` until the project is initialised, and `archivedAt` is `null` while it's live:

```json
{
  "id": "0f8fad5b-d9cb-469f-a165-70867728950e",
  "name": "Payments",
  "description": "Card and invoice data",
  "role": "ADMIN",
  "keyVersion": 1,
  "createdAt": "2026-11-04T06:36:46.000Z",
  "updatedAt": "2026-11-04T06:36:46.000Z",
  "archivedAt": null
}
```

- **Archived:** only the admin sees an archived project, in `GET /workspace` with `archivedAt` set, and only archive, un-archive and delete reach it; everyone else gets `404`. Its groups, members, devices and keys are untouched, so un-archiving brings everything back. A job that was creating envelopes stops; resume it after un-archiving.
- **Deleted:** keys, envelopes, members, invitations, device approvals and envelope jobs are removed (`src/cipseq/deletions.ts`). The `project` and `group` rows stay, with their names and `deletedAt`, because the operation records (`envelopeDelivery`) and the audit trail refer to them. A deleted project is never served again, not even to its admin.

- **Access:** a project has no direct members, only members of its groups. Someone in none of its live groups gets `404`, the same as for a project that doesn't exist. A group member who isn't the admin gets `403` on admin routes.
- **Passphrase:** it goes to the KMS and is never stored, logged or audited. The admin can change it, but a lost passphrase can't be recovered.
- **Rotation:** the KMS re-wraps the project encryption key under the new passphrase and a new salt. The key itself and the root key don't change, so anything wrapped under it stays valid. Old wrapped keys aren't kept: `projectKeyVersion` records only each version and its date.
- **Attempt limit:** 5 wrong passphrases per project in 15 minutes, then `429`, even for the correct passphrase, until the window ends. Project rotation and the group and device endpoints that take a passphrase share this limit. Attempts are counted in Redis, so those routes answer `503` while Redis is unreachable. A successful call resets the count, and a KMS failure doesn't use up an attempt.
- **KMS failures:** `503` when the KMS is unreachable or slower than 2 seconds. Other failures follow the `kmsCall()` mapping, usually `502`. Nothing is written, so the client can try again.
- **Audit:** each successful write records an event in the same transaction: `project.created`, `project.initialized`, `project.key_rotated`, `project.updated`, `project.archived`, `project.unarchived` or `project.deleted`. All but `project.initialized` and `project.key_rotated` carry the project's `name` at that moment, so the audit trail alone says what a deleted project was called. A `project.deleted` row written before archiving existed meant an archive; since then they carry `permanent: true`.

## CipSeq groups

Routes under `/api/v1/cipseq/projects/:projectId/groups`. They need the session cookie. Only the project admin can use them, except that a group's acting admin can revoke members from it: being an admin is per project, so anyone can create their own project, but can't change or approve anything in a project they aren't the admin of. Groups are read through `GET /api/v1/workspace`.

| Method   | Path                               | Description                                                                                                                                                                                                                                                                                                                                      |
| -------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST`   | `/`                                | Creates a group from `name` (1–100 characters), `description` (1–500 characters) and the project's `passphrase`, at GDEK version 1. The project admin becomes a group admin. Answers `201`, or `409` if the project isn't initialised.                                                                                                           |
| `PATCH`  | `/:groupId`                        | Updates only the fields sent: `name` and `description`.                                                                                                                                                                                                                                                                                          |
| `POST`   | `/:groupId/archive`                | Archives it, answering `204`: members lose access and engines get no envelopes, but everything stays. `409` if already archived.                                                                                                                                                                                                                 |
| `POST`   | `/:groupId/unarchive`              | Brings it back, answering `204`. Checks the free plan again. `409` if it isn't archived, or while its project is archived (un-archive the project first).                                                                                                                                                                                        |
| `DELETE` | `/:groupId`                        | **Permanent**, answering `204`. Needs `{ "confirmName": "<exact current name>" }` (`400` otherwise). Destroys the group's wrapped keys, envelopes, members, invitations and device approvals; the row stays with its name for the operation records and audit trail. Works on live and archived groups. `409` while its envelope job is running. |
| `POST`   | `/:groupId/rotate`                 | Replaces the group's keys using the `passphrase`, and moves to the next GDEK version. Answers `200` straight away with `envelopesToCreate` added, and a background job creates the envelopes. A group can rotate once in 48 hours, then `409` with `rotationAllowedAt`.                                                                          |
| `PATCH`  | `/:groupId/members/:userId`        | Sets `role` to `ACTING_ADMIN` or `MEMBER`. A group has at most one acting admin, so a second answers `409` until the first is changed back.                                                                                                                                                                                                      |
| `POST`   | `/:groupId/members/:userId/revoke` | The project admin or the group's acting admin removes the member and soft deletes their devices' envelopes for this group. No passphrase, KMS call or key change.                                                                                                                                                                                |
| `POST`   | `/:groupId/leave`                  | A member or the acting admin leaves, answering `204`: the same as being revoked (their devices lose this group's envelopes, no key change). An acting admin leaving leaves the group without one. The project admin gets `400`, because a project has exactly one admin; someone not in the group gets `404`. Audited as `group.member_left`.    |

Create, update, rotate and revoke answer with the group, and the role change answers with `userId`, `role` and `createdAt`:

```json
{
  "id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  "projectId": "0f8fad5b-d9cb-469f-a165-70867728950e",
  "name": "Finance",
  "description": "Invoices and payroll",
  "role": "ADMIN",
  "gdekVersion": 2,
  "createdAt": "2026-11-05T06:36:46.000Z",
  "updatedAt": "2026-11-05T06:36:46.000Z",
  "archivedAt": null
}
```

- **Archived groups:** only the project admin sees them (in `GET /workspace`, with `archivedAt` set). They raise no notifications, and their open invitations and device approvals aren't listed until they're un-archived.

- **Access:** someone outside the project gets `404`. Any other project member gets `403` on project admin routes, including an acting admin. The project admin can't be demoted or revoked (`400`), and an acting admin can't revoke themselves (`400`).
- **Roles are per group:** someone who is an acting admin of another group is a plain member here, and revoking them here leaves their role there unchanged.
- **Keys:** each create and rotate calls `CreateAndWrapNewGroupRootKeyAndGroupDataEncryptionKey`, which makes a new group root key and GDEK. Only the current pair is stored, in `groupKeys`. `groupKeyVersion` records each version number and its date.
- **Old versions are gone for new devices:** because old pairs aren't kept, a device registered after a rotation can't get an envelope for an older version, so it can't read older data.
- **What revoking protects:** the engine asks for the envelope on every operation and clears it straight away, so a normal engine is cut off at its next request. A modified engine could keep a copy, which opens anything encrypted with that GDEK until the project admin next rotates.
- **Concurrent changes:** `409` if another rotation got there first.
- **Errors and passphrases:** a wrong passphrase answers `403`, and the attempt limit and KMS failures work as for projects. The passphrase is never stored, logged or audited.
- **Audit:** `group.created`, `group.updated`, `group.archived`, `group.unarchived`, `group.deleted`, `group.key_rotated`, `group.member_role_changed` and `group.member_revoked`, each in the same transaction as the change. Create, update, archive, un-archive and delete carry the group's `name` at that moment.

## CipSeq invitations

Invitations are in-app only: nothing is emailed, and the admin has to tell the person separately. An invitation is stored against an email address and appears in `GET /api/v1/workspace` when someone with that address signs in, including if they sign up later.

Routes under `/api/v1/cipseq/projects/:projectId/groups/:groupId/invitations`:

| Method | Path           | Who                           | Description                                                                                                                                                                          |
| ------ | -------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST` | `/`            | Project admin or acting admin | Invites `email`, answering `201`. The project admin's invitation goes straight to the invitee (`PENDING_ACCEPTANCE`), and an acting admin's waits for approval (`PENDING_APPROVAL`). |
| `POST` | `/:id/approve` | Project admin                 | Sends an acting admin's invitation on to the invitee.                                                                                                                                |
| `POST` | `/:id/reject`  | Project admin                 | Refuses an acting admin's invitation.                                                                                                                                                |
| `POST` | `/:id/cancel`  | The inviter or project admin  | Cancels an open invitation.                                                                                                                                                          |

The invitee answers under `/api/v1/cipseq/invitations`:

| Method | Path           | Description                                                                                                                                                         |
| ------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/:id/accept`  | Joins the group as `MEMBER`, and sends an approval request for each of their devices. No keys change: a new member gets the current GDEK once a device is approved. |
| `POST` | `/:id/decline` | Declines. They can be invited again.                                                                                                                                |

An invitation answers with `{ id, projectId, groupId, inviteeEmail, status, invitedByUserId, createdAt }`.

- **Access:** someone outside the group gets `404`, so they can't confirm it exists. A plain group member gets `403`. An invitation for another email answers `404`.
- **Conflicts:** `409` if the person is already a member, an invitation is already open, or it has already been handled. Each status change applies only if the row still has the expected status, so two people can't act on one invitation.
- **No account check:** inviting answers the same whether or not the address has an account, so it can't be used to discover who has signed up.
- **Emails aren't verified:** anyone can sign up with an invited address and accept. They get no keys, because those need an approved device, but they can see the project and group details and members' names and emails. See the production checklist.

## CipSeq devices

A device registers once, the project admin approves it, and the gateway stores an envelope: the group's GDEK wrapped by the KMS for that device's ML-KEM-1024 key. The device gets the envelope from the [engine listener](#engine-listener), which also proves the device is genuine.

The device's user, under `/api/v1/cipseq/devices`:

| Method   | Path                                          | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST`   | `/`                                           | Registers `deviceId` (`dvc_` plus 43 base64url characters), `publicKey` (decodes to 1568 bytes), an optional `name` and an optional `os` (`WINDOWS`, `MACOS`, `LINUX`, `ANDROID`, `IOS` or `OTHER`; returned as `null` when not sent), answering `201`. Sends an approval request for each group the user is in; with none, it's just registered. Repeating it with the same user and key changes nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `POST`   | `/:deviceId/groups/:groupId/request-approval` | Asks again for one group, after a rejection or revoke, if they're still a member. Never project-wide, because that would give access to every group at once.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST`   | `/:deviceId/revoke`                           | Revokes it and its certificates everywhere, answering `204`. Permanent: the id can't be used again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `DELETE` | `/:deviceId`                                  | Revokes it everywhere if it isn't already, saves the groups it was approved for, then removes its envelopes, group approvals, certificate attempts and certificate notices, and hides it from `GET /workspace`, answering `204`. The device row and its (revoked) certificates stay for the operation records, the audit trail and recognising it if it's used again, and the id can't be registered again. `404` once deleted. Takes an optional body, `{ "lost": true, "signOutEverywhere": true }` (both default to `false`): `lost` alerts the admins of every group it was in at once and recommends a key rotation ([refused access](#refused-access)); `signOutEverywhere` first ends every other session of the user, keeping the one making the request, and answers `503` with nothing deleted if that fails. Audited as `device.deleted` with `lost`, and `auth.sessions_revoked` with the count. |
| `POST`   | `/certificate-notices/:noticeId/dismiss`      | Dismisses `DEVICE_CERTIFICATE_ISSUED`, answering `204`, also if there's nothing to dismiss.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

The admins, under `/api/v1/cipseq/projects/:projectId`:

| Method | Path                                           | Who                                       | Description                                                                                                                                                                                 |
| ------ | ---------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/devices/:deviceId/approve`                   | Project admin                             | Takes the `passphrase` and approves the device for all its waiting groups in the project. Creates the first envelope in the request, then starts the job. Answers with `envelopesToCreate`. |
| `POST` | `/devices/:deviceId/reject`                    | Project admin                             | Rejects it for all its waiting groups, answering `204`.                                                                                                                                     |
| `POST` | `/devices/:deviceId/revoke`                    | Project admin                             | Soft deletes all its envelopes in the project, answering `204`.                                                                                                                             |
| `POST` | `/groups/:groupId/devices/:deviceId/revoke`    | Project admin or the group's acting admin | Soft deletes its envelopes for this group, answering `204`.                                                                                                                                 |
| `POST` | `/groups/:groupId/envelopes/renew`             | Project admin                             | Resumes a stopped job with the `passphrase`, answering with `envelopesToCreate`. `409` while a job is running. With nothing missing, it doesn't check the passphrase.                       |
| `POST` | `/groups/:groupId/envelopes/completed/dismiss` | Project admin                             | Dismisses `ENVELOPES_COMPLETED`, answering `204`, also if there's nothing to dismiss.                                                                                                       |

- **Revoking:** no passphrase, KMS call or key change, so it works while the KMS is down. All versions of the envelopes are soft deleted at once. The device stays registered, so it can still be used in other groups and projects, unless its user revoked it everywhere.
- **Acting admins:** they can only remove members and devices from their own group, and can't target the project admin or themselves (`400`). Only the project admin can remove someone or something from a whole project.
- **The background job:** after an approval or rotation it creates the missing envelopes at the latest GDEK version, 5 at a time, and older envelopes stay live. It holds the passphrase in gateway memory until it finishes, and never in Redis, the database or logs. A revoke during a job is caught either by the revoke's own update or by the job re-checking after it saves.
- **When a job stops:** a wrong passphrase, a KMS failure or a restart stops it, with no retry. The passphrase is gone by then, so it can't restart itself: the admin sees `ENVELOPES_MISSING` and enters the passphrase again on the renew route. After a crash it shows as in progress, and renew answers `409`, for up to 2 minutes.
- **Timing:** a rotation of a 10,000-device group answered in about 200 ms and its job took about 5 minutes locally, with the gateway, KMS and database on one machine. It stored about 26 MB of envelopes and 2,000 audit rows.
- **Bulk imports:** run `ANALYZE` after inserting thousands of rows into near-empty tables. Until Postgres refreshes its statistics, `/workspace` can take about 15 seconds.
- **Errors:** `403` for a wrong passphrase or not being allowed, `404` for something hidden or missing, including another user's device, and `409` if the id belongs to someone else, has a different key or was revoked everywhere, or a request is already open. The attempt limit and KMS failures work as for projects.
- **Audit:** `device.registered`, `.approval_requested`, `.approved`, `.rejected`, `.revoked`, `.envelopes_created` and `.envelope_job_dismissed`, each in the same transaction as the change.

## Engine listener

A second Nest app in the same process, for the engine on each device. It serves its own TLS on `DEVICE_ENGINE_PORT` and **must be published directly, never through Traefik**, because a proxy would break both the [TLS pin](docs/tls-pins.md) and the device certificate. It's off until `DEVICE_ENGINE_ENABLED=true`. Only the routes below are mounted, so sign-in, the dashboard and `/ready` return `404` here, and enrol and renew return `404` on the console port.

Under `/api/v1/cipseq`:

| Method | Path                                   | Session | Certificate | Description                                                                                                                         |
| ------ | -------------------------------------- | ------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/devices`                             | Yes     | No          | Registers a device, as on the console port                                                                                          |
| `POST` | `/devices/:deviceId/certificate`       | Yes     | No          | Enrols with `{ "csr": "<PEM>" }`. `201` for a new certificate and `200` for an exact retry. Retires the old certificate at once     |
| `POST` | `/devices/:deviceId/certificate/renew` | No      | Yes         | Renews with a new key. The old certificate keeps working for 24 hours                                                               |
| `POST` | `/crypto/encrypt`                      | Yes     | Yes         | Takes `groupId` and returns the current envelope. `503` with `Retry-After` while a new one is being created, and never an older one |
| `POST` | `/crypto/decrypt`                      | Yes     | Yes         | Takes `groupId` and `gdekVersion`, and returns that version                                                                         |
| `POST` | `/crypto/operations/:requestId/result` | Yes     | Yes         | The engine reports how an operation went ([operation audit](#operation-audit))                                                      |

Both crypto routes answer `403` with `code: PLAN_LIMIT_REACHED` and `resetsAt` once a free account has used its month's [encryptions or decryptions](#free-plan-and-master-accounts). The refusal comes after the certificate and group checks, and isn't counted.

- **Connection:** TLS 1.3 with `SecP256r1MLKEM768` only, so ordinary `curl` and most monitoring probes fail the handshake. Check the console port's `/ready` instead, and the pin as in [docs/tls-pins.md](docs/tls-pins.md).
- **Session:** `Authorization: Bearer <token>`, using the signed token from the `set-auth-token` header at sign-in. Sessions last a fixed 1 day and aren't extended, on the dashboard too.
- **Certificate answers:** enrol and renew return exactly `certificate`, `serialNumber`, `notBefore` and `notAfter`. `495` means the certificate is missing, invalid, expired or retired, so enrol again. `403` means enrolling won't help. `409` means the CSR belongs to a retired certificate, so make a new key. `429` and `503` carry `Retry-After`.
- **Limits:** 30 enrol or renew requests per device an hour, 5 new enrolments an hour, 5 renewals a day, 60 requests per device and 600 per IP a minute. Operation results are counted apart, 60 per device a minute, so they never use up the fetches' budget. These need Redis and answer `503` without it. A firewall connection limit is still needed in front of the port, because they can't stop TLS handshakes.
- **Revoking:** `POST /cipseq/devices/:deviceId/revoke` also revokes its certificates, and the next request gets `495`. Revoking from a group or project leaves the certificate alone, because the device stays in its other groups.
- **Audit:** `device.certificate_enrolled`, `.certificate_renewed`, `.certificate_refused`, `.certificate_issue_failed`, `.certificate_notice_dismissed`, `.envelope_delivered` and `.access_refused` ([refused access](#refused-access)).

Every route, field and answer is also in Swagger at `/api/v1/docs` on the console port, under the `engine` tag. See [docs/device-certificates.md](docs/device-certificates.md) for what's implemented and tested, [docs/tls-pins.md](docs/tls-pins.md) for keys and rotation, and [docs/envelope-signing.md](docs/envelope-signing.md) for signing.

### Operation audit

The engine names each encrypt or decrypt with its own `requestId`, sends what it protects with the envelope fetch, and reports the result afterwards. Both go on the operation's `envelopeDelivery` row. The engine sends the new fields only with its `CIPSEQ_OPERATION_AUDIT=on` setting. Today's bodies (`{groupId}`, `{groupId, gdekVersion}`) still work: they get a gateway UUID and no result is expected.

- **Fetch fields:** `requestId` (a UUID of any version, lowercase with hyphens), `dataKind` (`TEXT`, `FILE` or `STREAM`), `mimeType` (only with `FILE`), `sizeBytes` (0 to 2^53 − 1), `requestedAt` (UTC with milliseconds, the device's clock) and, on decrypt only, `itemHash` (`ih1.` or `ihf1.` + 43 base64url characters). With `requestId`, all but `mimeType` are required. Without it, none are allowed. The answer echoes the engine's `requestId`.
- **Engine version:** the optional `X-Cipseq-Engine-Version` header on a fetch (1 to 64 letters, digits or `. + _ -`) is stored on the delivery and, when it changes, on the device.
- **The same fetch again:** the same device and body get the same answer, `200`, with no new row, so it isn't counted twice against the usage cap or the metrics. Another device or another body under that `requestId` gets `409`. A refused fetch writes no row and can simply be sent again.
- **Result:** `POST /crypto/operations/:requestId/result` with `status` (`SUCCEEDED` or `FAILED`), `errorCode` (only with `FAILED`, `^[a-z_]{1,40}$`), `itemHash` (only for an encrypt that succeeded), `durationMs` (0 to 3,600,000) and `completedAt`. `200` when stored or the same result is sent again, `409` for a different one, `404` for an unknown id, another device's or a refused fetch, and `400` for a bad body.
- **Outcome:** `PENDING` from the fetch, then `SUCCEEDED` or `FAILED`. A result missing 10 minutes after the fetch shows as `UNKNOWN`. No job changes the row, so a late result still replaces it.
- **Item history:** `POST /api/v1/cipseq/projects/:projectId/groups/:groupId/item-history` on the console port, with `{ "itemHash": "ih1.…" }`, returns that item's operations in that group, oldest first, at most 500, and in `refusals` the refused attempts to open it there by devices not approved for the group. Only the project admin and the group's acting admin can read it (`403` for other members, `404` for outsiders). It's a POST so the hash stays out of URLs, logs and traces.
- **Trust and privacy:** every value but the gateway's own times comes from the device and can be false. Use it for dashboards, support and spotting unusual activity, never for authorization or billing. The size, kind, media type and `itemHash` are personal data about what a user protected: they're never logged, and `itemHash` acts as a tracking id, so its history stays inside one group.
- **Write load:** each operation adds one update when its result arrives. The table has `fillfactor = 90` so most of those updates skip the indexes, and autovacuum runs at 2% dead rows.

### Refused access

Refused attempts by devices CipSeQ knows are recorded and alerted (`src/cipseq/access-refusals.ts`). Outsiders, with no registered device, never reach the gateway, so there's nothing to record for them.

| `reason`                 | When                                                                                                                                                                          | Who is alerted                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `NOT_APPROVED_FOR_GROUP` | A registered device asks for a live group's envelope (encrypt, or decrypt at any version) without being approved for it. The answer stays `404`                               | The project admin and the group's acting admin                   |
| `DEVICE_REMOVED`         | A revoked or deleted device that still has its certificate reaches the engine listener, whatever refuses it (`401` with no session, `495` for its revoked certificate, `403`) | Its owner, and the admins of each group it had been approved for |
| `DEVICE_LOST`            | The same, for a device its owner deleted with `lost: true`                                                                                                                    | The same                                                         |

- **Record:** one `accessRefusal` row per attempt, kept like `envelopeDelivery` (a removed device writes one per group it was in), and a `device.access_refused` audit row. A removed device is recorded at most once a minute. The `itemHash` of a refused decrypt is stored for item history, never logged or audited.
- **Alerts:** a workspace notification per recipient, device and group, shown until dismissed; later attempts add to its `attemptCount`. An email goes out at most once an hour per recipient, device and group, with no names in the subject and no links. Without Redis there's no throttle, so no email; the notification still shows. Neither can be turned off in the settings.
- **Lost devices:** deleting a device with `lost: true` alerts its former groups' admins at once (`DEVICE_LOST`), and shows the project admin `KEY_ROTATION_RECOMMENDED` for each group whose key the device had, until the group's key version moves past it. Revoking never rotates keys, so a modified engine could still open anything encrypted under a key it kept.
- **Rotation after a revocation:** every revocation of a device that had a group's key does the same, for the project admin: a member removed from a group or project, a member leaving, a device revoked from a group, a project or everywhere, and a device deleted. Each writes a `keyRotationRecommendation` row per group and device in the revocation's transaction (`recommendRotationWrite()`, `src/cipseq/revocations.ts`), with `rotationReason` (`MEMBER_REMOVED`, `MEMBER_LEFT`, `DEVICE_REVOKED`, `DEVICE_DELETED`; `DEVICE_LOST` for a lost device, which wins when both apply) and the newest key version the device had. A device that never had an envelope raises nothing. It shows until the group's key is rotated past that version or it's dismissed; a later revocation of the same device raises it again. Only the project admin sees it, because only they can rotate.
- **Routes**, on the console port:

  | Method | Path                                                                                            | Who                                       | Description                                                                                                                           |
  | ------ | ----------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
  | `GET`  | `/api/v1/cipseq/projects/:projectId/groups/:groupId/access-refusals`                            | Project admin or the group's acting admin | The group's refusals, newest first, at most 500, with `truncated`. Never the `itemHash`. `403` for other members, `404` for outsiders |
  | `POST` | `/api/v1/cipseq/access-refusals/notices/:noticeId/dismiss`                                      | The recipient                             | Dismisses `ACCESS_REFUSED` or `DEVICE_LOST`, answering `204`, also if there's nothing to dismiss                                      |
  | `POST` | `/api/v1/cipseq/projects/:projectId/groups/:groupId/rotation-recommendations/:deviceId/dismiss` | Project admin                             | Dismisses `KEY_ROTATION_RECOMMENDED` (lost or revoked), answering `204`; `404` if there's no such recommendation                      |

## CipSeq metrics

Counts of encryptions and decryptions. The gateway never sees the operations, but the engine fetches an envelope for each one, so every successful delivery on `/crypto/encrypt` or `/crypto/decrypt` writes an `envelopeDelivery` row with its audit row, in one transaction. Counting starts from the deploy that added the table.

Under `/api/v1/cipseq/metrics`, on the console port:

| Method | Path                        | Description                                                                                                                                                                                                                  |
| ------ | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/leaderboard?period=`      | For the caller's own admin projects: the top 10 projects, users and devices, the totals and one time series. `period` is `today`, `week`, `month` (default), `year` or `all`. Empty lists for someone who's admin of nothing |
| `GET`  | `/usage?scope=&id=&period=` | Totals and a time series for one `project`, `group`, `user` or `device`. `period` is `today`, `week`, `month` or `year`                                                                                                      |

- **Buckets:** in UTC, with every bucket present and empty ones as zeros. `today` has 4 six-hour buckets, `week` and `month` one per day for the last 7 or 30 days, `year` one per calendar month for the last 12, and `all` one per month from the first delivery. The current bucket is partial.
- **Usage access:** a project or group needs its project admin. Anyone can read themselves and their own devices, everywhere. Another user or device is counted only inside the caller's admin projects, and only if it's in one of them. Anything else answers `404`, the same as an unknown id.
- **Ranking:** by total, then encryptions, then id. Users and devices are counted only inside the caller's admin projects.
- **Engine-reported columns:** the [operation audit](#operation-audit) fills `dataKind`, `mimeType`, `sizeBytes`, `itemHash`, `outcome` and the rest. The metrics don't use them yet: every row still counts as one operation, whatever its outcome.
- **Timing:** over 100,000 deliveries in one project, the slowest call (leaderboard `all`) took about 100 ms locally.

Swagger at `/api/v1/docs` (tag `cipseq`) has the full response shapes and an example for each period, for the frontend.

## Free plan and master accounts

Every account except the master accounts is on the free plan, unless it has a live paid subscription ([Billing](#billing)), whose tier sets its limits instead. Each free-plan limit is an environment variable (see [Configure the environment](#2-configure-the-environment)); these are the defaults:

| Limit                                                                                      | Default | Whose plan          | Checked on                               |
| ------------------------------------------------------------------------------------------ | ------- | ------------------- | ---------------------------------------- |
| Projects you're admin of                                                                   | 1       | The caller's        | `POST /cipseq/projects`                  |
| Groups per project                                                                         | 2       | The project admin's | `POST /cipseq/projects/:id/groups`       |
| People per group besides the admin (members, acting admin included, plus open invitations) | 3       | The project admin's | Inviting, and accepting an invitation    |
| Active devices                                                                             | 1       | The caller's        | `POST /cipseq/devices`, on both ports    |
| Encryptions a month (UTC)                                                                  | 500     | The caller's        | `/crypto/encrypt` on the engine listener |
| Decryptions a month (UTC)                                                                  | 500     | The caller's        | `/crypto/decrypt` on the engine listener |

A refusal answers `403` before anything is written (and, for groups, before the passphrase is tried):

```json
{
  "statusCode": 403,
  "error": "Forbidden",
  "code": "PLAN_LIMIT_REACHED",
  "limit": "projects",
  "max": 1,
  "message": "The free plan allows 1 project"
}
```

The monthly limits add `resetsAt`, the 1st of next month in UTC. `limit` is one of `projects`, `groupsPerProject`, `peoplePerGroup`, `devices`, `encryptionsPerMonth` and `decryptionsPerMonth`.

- **Freeing a slot:** deleting a project or group, revoking a device everywhere, revoking a member, or cancelling, rejecting or declining an invitation.
- **Whose plan:** group and people limits follow the project admin, so a master's projects have no limits for anyone. The monthly limits follow the user doing the operation, even in a master's projects.
- **Existing data:** nothing is removed. An account already over a limit keeps everything, but can't add more until it's under. An invitation sent before the limit is refused on accept if the group is full.
- **Races:** each check counts and writes in one transaction, under a Postgres advisory lock per user, project or group, so two requests can't both take the last slot.
- **Changing a limit:** the free plan is a tier row (code `free`), changed like any tier with `PATCH /admin/billing/plans/:planId` (name, description, limits, order); it applies to every free user within 30 seconds. It can't be deactivated or given a price (`409 FREE_PLAN_FIXED`), and `GET /api/v1/billing/plans` lists it first with `prices: []`. The `FREE_PLAN_MAX_*` variables only fill the row the first time the gateway starts without it. A paid tier's refusals name the tier (`"The Pro plan allows 10 projects"`).

**Master accounts** are the addresses in the auth database's `masterAccount` table, once the address is verified. They're added and removed with an admin API key:

| Method   | Path                           | Description                                                                                                         |
| -------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `GET`    | `/api/v1/admin/masters`        | Every master email, with its account if one exists (`accountId`, `name`, `verified`), `addedAt` and `addedByUserId` |
| `POST`   | `/api/v1/admin/masters`        | `{ email }`: makes it a master (`201`). The account needn't exist yet. `409` if it already is one                   |
| `DELETE` | `/api/v1/admin/masters/:email` | Removes it (`204`); the account stays, with its plan's limits. `404` if it isn't a master                           |

Each change is audited as `master.added` or `master.removed` under the key's creator, and emailed to every master account (and to the one removed). It applies at once on the instance that made it and within 30 seconds on the others, which refresh the list from the table. `MASTER_EMAILS` only fills the table the first time it's empty.

They have no limits, and they alone can read the one master route (everything else for running the platform is on the [admin routes](#admin-api-keys), with an admin API key):

| Method | Path                     | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------ | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/api/v1/master/metrics` | Platform-wide counts for `today`, `week`, `month` and `year`, each with totals, a time series and the [platform statistics](#platform-statistics). Served from a snapshot taken at 00:00, 06:00, 12:00 and 18:00 UTC (and at startup if the stored one is older or from an older version), so the figures are at most 6 hours old; `generatedAt` says when. With `from` and `to`, a [custom range](#platform-statistics) computed live. Anyone else gets `404` |

```json
{
  "generatedAt": "2026-11-12T10:15:00.000Z",
  "periods": {
    "today": {
      "start": "2026-11-12T00:00:00.000Z",
      "end": "2026-11-13T00:00:00.000Z",
      "totals": {
        "encryptions": 120,
        "decryptions": 340,
        "accountsCreated": 4,
        "accountsDeleted": 0,
        "projectsCreated": 2,
        "projectsDeleted": 0,
        "groupsCreated": 3,
        "groupsDeleted": 1,
        "devicesRegistered": 5,
        "membersRevoked": 1,
        "devicesRevoked": 2
      },
      "series": [
        {
          "start": "2026-11-12T00:00:00.000Z",
          "end": "2026-11-12T06:00:00.000Z",
          "encryptions": 40,
          "...": "the same 11 counts"
        },
        {
          "start": "2026-11-12T06:00:00.000Z",
          "end": "2026-11-12T12:00:00.000Z",
          "encryptions": 80,
          "...": "the same 11 counts"
        },
        {
          "start": "2026-11-12T12:00:00.000Z",
          "end": "2026-11-12T18:00:00.000Z",
          "encryptions": 0,
          "...": "the same 11 counts"
        },
        {
          "start": "2026-11-12T18:00:00.000Z",
          "end": "2026-11-13T00:00:00.000Z",
          "encryptions": 0,
          "...": "the same 11 counts"
        }
      ]
    },
    "week": {
      "start": "2026-11-06T00:00:00.000Z",
      "end": "...",
      "totals": {},
      "series": ["7 days"]
    },
    "month": {
      "start": "2026-10-16T00:00:00.000Z",
      "end": "...",
      "totals": {},
      "series": ["4 weeks"]
    },
    "year": {
      "start": "2025-12-01T00:00:00.000Z",
      "end": "...",
      "totals": {},
      "series": ["12 months"]
    }
  }
}
```

- **Periods and buckets,** all in UTC:

  | Period  | Window                                          | Buckets                                             |
  | ------- | ----------------------------------------------- | --------------------------------------------------- |
  | `today` | Since midnight                                  | 4 of 6 hours                                        |
  | `week`  | The last 7 days, including today                | 7 of 1 day                                          |
  | `month` | The last 4 weeks (28 days), including today     | 4 of 7 days, the last ending at tomorrow's midnight |
  | `year`  | The last 12 calendar months, including this one | 12 of 1 month                                       |

  Every bucket is present, empty ones as `0`, oldest first. The current bucket is partial (today's later buckets are `0`). `end` is exclusive, and `totals` is the sum of `series`. `month` is 28 days here, not the 30 of the [usage charts](#cipseq-metrics), so its weeks are equal.

- **Sources:** encryptions and decryptions from `envelopeDelivery`; accounts from the auth database's `user` table; projects, groups and devices from their `createdAt`, and permanent deletes from `deletedAt` (a deleted row stays, so created counts include ones deleted since); archives from `project.archived` and `group.archived` audit rows; revocations from audit rows (`group.member_revoked` and `project.member_revoked`; `device.revoked` from a group, a project or everywhere), one per revocation.
- **Accounts deleted:** always `0` for now. Deleting an account isn't possible yet, and that work must write an `account.deleted` audit row.

### Platform statistics

Each period, and a custom range, also carries these sections, for the whole period (`src/master/platform-stats.ts`):

| Field               | What it is                                                                                                                                                                                                                                                            | Source             |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `apiCalls`          | Requests to the main API, `total` and `byArea` (`cipseq` with `/workspace`, `dashboard`, `auth`, `master`, `other`), plus `unmatched` (requests for no route, mostly scanners, not in `total`)                                                                        | Request counter    |
| `engineCalls`       | Requests on the engine port, `total` and `byCall`: `register`, `enrol`, `renew`, `encrypt`, `decrypt` (refused fetches included), `result`, `other`                                                                                                                   | Request counter    |
| `successRate`       | For `encrypt` and `decrypt`: `succeeded`, `failed`, `unknown` (no result 10 minutes after the fetch) and `rate` = succeeded / (succeeded + failed + unknown), or `null` with none. Results still due, and engines that report none, are left out                      | `envelopeDelivery` |
| `errors`            | `engine`: failed operations by the `errorCode` the engine reported. `gateway`: answers of 400 or more, by route and status. Each with `distinct` and `items`, most frequent first                                                                                     | Both               |
| `latencyByOs`       | Average `durationMs` per device OS and operation, over the operations that reported one. A device that never sent its OS is `UNKNOWN`                                                                                                                                 | `envelopeDelivery` |
| `bytesByOs`         | Plaintext bytes per device OS and operation                                                                                                                                                                                                                           | `envelopeDelivery` |
| `leaderboard`       | The 100 users with the most operations: name, email, `plan` (`FREE`, or `MASTER`), operations, success rate, bytes encrypted and decrypted, average encrypt and decrypt time, live `projects` they administer or are in a group of (as of now), and `lastOperationAt` | Both databases     |
| `topEndpoints`      | The 10 most called routes on both ports, with `avgMs`, the gateway's own handling time                                                                                                                                                                                | Request counter    |
| `users`, `projects` | `active` (an operation in the 14 days before the period's end, or now if sooner), `inactive` (operations, none in those 14 days) and `never`. Only accounts, and projects not deleted, that existed at the end                                                        | Both databases     |

- **The request counter** (`src/lib/request-stats.ts`) counts every request on both ports by hour, method, route template and status, in memory, and adds the counts to `apiRequestStat` every minute and at shutdown, so a crash loses at most a minute. Only the route template is kept (`/api/v1/cipseq/projects/:id`), never the path, so no id or token is stored. Not counted: `GET /api/v1`, `/health`, `/ready`, the API docs, both metrics routes and CORS preflights. **Counts start when the counter was deployed**: earlier periods show `0` for `apiCalls`, `engineCalls`, gateway errors and `topEndpoints`. A custom range is matched by the hours it starts and ends in.
- **Engine claims:** durations, sizes and error codes come from the engines. They're fine for statistics and never used for billing or limits.

**Custom ranges:** `GET /api/v1/master/metrics?from=<ISO 8601>&to=<ISO 8601>` (and the same on `/admin/metrics`) computes one range live, instead of the snapshot, and answers `{ "generatedAt": "...", "range": { "start", "end", "totals", "series", "apiCalls", "...": "every section" } }`.

- **Rules:** `from` before `to`, at most 366 days, `to` not in the future; otherwise `400`. Send both or neither.
- **Buckets:** UTC hours up to 2 days, days up to 92 days, calendar months after that. The first and last can be partial.
- **Limits:** 5 custom ranges a minute per master account or admin key. The queries stop after 30 seconds, answering `503`.

### Admin API keys

Management dashboards read the same figures without an account, with an admin API key:

| Method | Path                    | Who              | Description                                                                                                                                |
| ------ | ----------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET`  | `/api/v1/admin/metrics` | An admin API key | The same response as `/master/metrics`, snapshot or custom range. 30 requests a minute per key. A missing, wrong or revoked key gets `404` |

```bash
curl -H "Authorization: Bearer cip_admin_…" https://<gateway>/api/v1/admin/metrics
```

- **Managed only from the server:** there's no web route to create, list or revoke a key, so a leaked key or session can never make another. Run on the server or in the container (locally, `npm run build` first):

  ```bash
  npm run admin-keys -- create --name "Admin dashboard" --as <master email>
  npm run admin-keys -- list
  npm run admin-keys -- revoke <keyId> --as <master email>
  ```

  `--as` names the master account the change is made for (it must be a master with a verified email): it's audited under that account and every master account is emailed. `create` prints the key once, on stdout; `list` shows ids, names, the first 16 characters, the creator's id, when it was created, last used and revoked, never a key. At most 10 keys are active (`create` refuses past that). Exit codes: `0` done, `1` wrong usage, `2` refused (not a master, too many keys, unknown key). The code is `src/cli/admin-keys.ts`, using `src/master/admin-keys.ts`.

- **Where to run it:** wherever the gateway's code and settings are, because it uses the same databases and SMTP settings as the gateway.
  - **Locally:** `npm run build` once, then `npm run admin-keys -- …` in the project folder. It reads `.env` (or `.env.dev`) like the gateway.
  - **A deployed gateway in Docker:** inside its running container, which has the built code and the server's environment: `docker exec -it <gateway container> npm run admin-keys -- list`. On Coolify, open the gateway's **Terminal** and run `npm run admin-keys -- …` there. Running it on your own machine against a server's database isn't the intended way.
  - **Only when a key is needed:** existing keys keep working, so nothing has to be run on deploy. Use it when the admin dashboard needs its first key or a new one, or to revoke one.
- **Storage:** a key is `cip_admin_` and 43 random base64url characters. Only its SHA-256 is stored, with its first 16 characters to tell keys apart, its name, who created and revoked it, and when it was last used (to the minute). It's never logged.
- **Records:** creating and revoking are audited as `admin_key.created` and `admin_key.revoked`, and every master account is emailed each time.
- **From a server only:** call `/admin/metrics` from the dashboard's backend. A key in browser code can be copied by anyone who opens the page, and the route isn't open to other sites' browsers (CORS).

### User list

`GET /api/v1/admin/users` (admin API key only) lists every account for the admin dashboard, for infinite scroll: `q` (part of the name or email, or an exact id), `plan` (`free`, `master` or a tier code), `accountType` (`INDIVIDUAL`, `COMPANY`, `NONE`), `verified`, `sort` (`createdAt`, `name`, `email`), `order`, `limit` (1–100, default 25) and `cursor`. It answers `{ users, nextCursor, total }`; `total` is on the first page only. Pages are keyset pages over the auth database's `user` table, ordered by the sort column then the id, so none repeats or skips a row (`src/admin/user-list.ts`). Each row has the account, `master`, `plan`, `lastSignInAt`, `projectsAdministered` and `devices`, read for the whole page at once; never the phone number. The `plan` filter reads the paying users from CipSeq first (`paidTiers()`, the same rule as `paidPlanFor()`).

### Debug mode

An admin API key can make the gateway print every request on its terminal for a while, to follow what's being called:

| Method | Path                  | Who              | Description                                                                                          |
| ------ | --------------------- | ---------------- | ---------------------------------------------------------------------------------------------------- |
| `GET`  | `/api/v1/admin/debug` | An admin API key | `{ enabled, until, enabledByUserId, enabledWithKeyId }`                                              |
| `PUT`  | `/api/v1/admin/debug` | An admin API key | `{ "enabled": true, "minutes": 15 }` (1–60, default 15) or `{ "enabled": false }`; returns the state |

- **What's printed:** one `[Debug]` line per request on both ports, after the answer is sent: the port, method, path without its query string, status, time taken, and the `user=`, `device=` or `key=` id (or `anonymous`), like `MAIN GET /api/v1/cipseq/projects/<id> 200 14ms user=<id>`. Never a body, header, cookie, token or email: a path parameter named `email`, `token` or `code`, or one that isn't a plain id, is printed as its `:name`, and a path that matches no route as `(unmatched)` (`src/lib/debug-requests.ts`).
- **Always ends:** the switch is a Redis key with a TTL (`gateway:debug-mode`), read by every instance every 5 seconds; each instance also stops at the end time on its own, even while Redis is down. Changing it while Redis is down answers `503`. It's off after a restart only if its time has run out.
- **Records:** turning it on or off is audited as `debug.enabled` or `debug.disabled` and emailed to every master account; running out isn't. The terminal says when printing starts and stops.

## Terms and Conditions

Admin API keys publish versions of the Terms and Conditions; the newest one is current, and every user must accept it (`src/terms/`). The text and the acceptances are in the auth database (`termsVersion`, `termsAcceptance`).

| Method | Path                                  | Who                | Description                                                                                                                                                                                                                 |
| ------ | ------------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/api/v1/terms/current`               | Anyone, no session | The current version: `{ id, version, content, contentSha256, publishedAt }`, for the sign-up page too. `404` until one is published                                                                                         |
| `POST` | `/api/v1/terms/accept`                | Signed in          | `{ "termsVersionId" }`: accepts the current version, recording the time, the client's IP address and browser. An older version answers `409`, an unknown one `404`. Accepting again answers `200` with the first acceptance |
| `POST` | `/api/v1/admin/terms`                 | An admin API key   | `{ "version", "content" }`: publishes a new version, current at once. `version` is a unique label (1–32 letters, digits or `. _ -`), `content` Markdown of at most 200,000 characters. `409` for a label that exists        |
| `GET`  | `/api/v1/admin/terms`                 | An admin API key   | Every version, newest first, without the text, each with `acceptedCount`                                                                                                                                                    |
| `GET`  | `/api/v1/admin/terms/:termsVersionId` | An admin API key   | One version, with its text                                                                                                                                                                                                  |

```bash
curl -X POST https://<gateway>/api/v1/admin/terms \
  -H "Authorization: Bearer cip_admin_…" -H "Content-Type: application/json" \
  -d '{ "version": "2026-12", "content": "# Terms and Conditions\n\n…" }'
```

- **Grace period:** users who existed when a version was published have 30 days to accept it (`TERMS_ACCEPTANCE_DAYS`). Until they do, `GET /workspace` has a `TERMS_ACCEPTANCE_REQUIRED` notification with `id` (the version to accept), `termsVersion` and `acceptBy`. Someone who signs up after it was published must accept it before anything else.
- **After the deadline:** until they accept, every signed-in route on both ports answers `403` with `{ code: "TERMS_NOT_ACCEPTED", termsVersionId, version, acceptBy }`, except `GET /workspace` and the terms routes (`@TermsExempt()`). Sign-in and sign-out are public, so they keep working. The engine listener is refused too.
- **Checked in the `AuthGuard`:** the current version is kept in memory for 30 seconds per instance, and the acceptance is looked up only once the deadline has passed, so most requests read nothing. If the database can't answer then, the request answers `503`. With no version published, nothing is checked.
- **Versions never change:** a published version can't be edited or removed (an acceptance holds it). To update the terms, publish another, which everyone accepts again. `contentSha256` proves which text each acceptance was for.
- **Records:** publishing writes a `terms.published` audit row (the version, its SHA-256, the key's id and name) under the master account that created the key, after the version commits; a failed audit write is logged. Every master account is emailed, so a stolen key can't change the terms unseen.

## Billing

Paid tiers for customers in India, paid in INR through [Razorpay](https://razorpay.com), monthly or yearly (`src/billing/`, tables in the CipSeq database). Individual tiers are Razorpay subscriptions (autopay); company tiers are priced per seat and paid by invoice ([Company plans](#company-plans-seats-paid-by-invoice)). Card and UPI details never reach the gateway: the browser pays in Razorpay Checkout. Without the three `RAZORPAY_*` variables, the billing routes answer `503` with `code: BILLING_UNAVAILABLE`, `GET /dashboard/billing` says `available: false`, and everyone stays on the free plan.

**Tiers, from the admin dashboard** (an [admin API key](#admin-api-keys)):

| Method   | Path                                                          | Description                                                                                                                                                                                                                                                                                                     |
| -------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST`   | `/api/v1/admin/billing/plans`                                 | `{ code, name, accountType?, description?, maxProjects, maxGroupsPerProject, maxPeoplePerGroup, maxDevices, maxEncryptionsPerMonth, maxDecryptionsPerMonth, sortOrder? }`: a tier. Every limit must be sent, `null` for unlimited. `code` is unique and never changes (`free` and `master` are reserved)        |
| `GET`    | `/api/v1/admin/billing/plans`                                 | Every tier, with every price and `activeSubscribers`                                                                                                                                                                                                                                                            |
| `PATCH`  | `/api/v1/admin/billing/plans/:planId`                         | Changes the name, description, limits, `active` or `sortOrder`. New limits reach every subscriber within 30 seconds                                                                                                                                                                                             |
| `POST`   | `/api/v1/admin/billing/plans/:planId/prices`                  | `{ period: MONTHLY \| YEARLY, amountMinor, forEmail? }`: in paise, GST included. An individual tier's price creates the plan on Razorpay first; a company tier's is per seat and creates nothing there. `forEmail` (company tiers only) makes a negotiated price, offered only to that account and never listed |
| `DELETE` | `/api/v1/admin/billing/prices/:priceId`                       | Stops offering a price; its subscribers keep it                                                                                                                                                                                                                                                                 |
| `POST`   | `/api/v1/admin/billing/company-subscriptions`                 | `{ email, priceId, seats, paymentTermsDays? }`: sets a company up with negotiated terms, with the same checks as subscribing itself, and issues its first invoice                                                                                                                                               |
| `GET`    | `/api/v1/admin/billing/company-subscriptions`                 | Live company plans with their seats, seats in use, period and unpaid invoices                                                                                                                                                                                                                                   |
| `PATCH`  | `/api/v1/admin/billing/company-subscriptions/:subscriptionId` | `{ seats?, paymentTermsDays? }`: the same seat rules as the company's own route; payment terms apply to invoices issued from then on                                                                                                                                                                            |

**Users:**

| Method | Path                                             | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------ | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/api/v1/billing/plans`                          | No session. Active tiers with active prices, for the pricing page                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `GET`  | `/api/v1/dashboard/billing`                      | `{ available, plan, subscription, details }`: the plan whose limits apply, the newest subscription, the billing details                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `PUT`  | `/api/v1/dashboard/billing/details`              | `{ billingState, gstin? }`: the GST state code (place of supply, such as `27`) and, for a company, its GSTIN, whose first two digits must be the state. Needs a phone number on the profile first (`409 PHONE_REQUIRED`). Creates the Razorpay customer, or updates it with the current name, email, phone number and GSTIN                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `POST` | `/api/v1/dashboard/billing/subscriptions`        | `{ priceId, seats? }` (`seats` for a company tier). An individual tier links the Razorpay customer to the new subscription and returns `{ subscriptionId, providerSubscriptionId, keyId, prefill, … }` to open Razorpay Checkout with (no `customer_id`: Razorpay refuses it in Checkout on card payments); `prefill` (`name`, `email`, `contact`) spares the customer Razorpay's contact screen. A company tier issues the first invoice instead and returns it with its `order_id` for Checkout. `409` with `code` `ACCOUNT_TYPE_REQUIRED`, `ACCOUNT_TYPE_MISMATCH` (a tier for the other account type), `SEATS_IN_USE`, `PHONE_REQUIRED`, `BILLING_DETAILS_REQUIRED`, `SUBSCRIPTION_EXISTS` or `MASTER_ACCOUNT`. Calling it again before paying reuses the subscription, or replaces it for another price or seat count |
| `POST` | `/api/v1/dashboard/billing/invoices/verify`      | `{ razorpay_payment_id, razorpay_order_id, razorpay_signature }` from Checkout opened with an invoice's `order_id` (company plans). Checks the signature, then reads the invoice from Razorpay and applies it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST` | `/api/v1/dashboard/billing/seats`                | `{ seats }`, company plans: more seats issue a prorated invoice; fewer apply from the next period. `409 SEATS_IN_USE` below the seats in use, `SEAT_CHANGE_UNSUPPORTED` on an individual plan or before the first payment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `POST` | `/api/v1/dashboard/billing/subscriptions/verify` | `{ razorpay_payment_id, razorpay_subscription_id, razorpay_signature }` from Checkout's handler. Checks the signature, then reads the subscription from Razorpay and applies it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `POST` | `/api/v1/dashboard/billing/cancel`               | Cancels at the end of the paid period. Idempotent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `GET`  | `/api/v1/dashboard/billing/invoices`             | Invoices, newest first, with Razorpay's GST invoice link. A company's `issued` invoices are still to pay, with their `order_id` and due date                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST` | `/api/v1/billing/webhooks/razorpay`              | For Razorpay only (not in the API docs): signed with `RAZORPAY_WEBHOOK_SECRET`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

- **Which limits apply:** a subscription's tier holds while it's `ACTIVE` or `PENDING` (a renewal being retried) and its `currentPeriodEnd` is less than 3 days ago. One cancelled by its user holds until `currentPeriodEnd`, with no grace. After that, the free plan's. Checking the period end, not only the status, means a missed webhook can't keep a tier forever. Master accounts never subscribe.
- **State comes only from Razorpay:** a signed webhook, or a fetch from Razorpay's API after checkout. The browser's word is never trusted. Each webhook's event id is stored (`paymentEvent`) in the transaction that applies it, so a resent event changes nothing twice, and a failed one runs again on Razorpay's retry. An event older than the stored state is ignored. Only the event's id, type and subscription are stored, never the payload.
- **Webhook setup:** in the Razorpay dashboard, add `https://<gateway>/api/v1/billing/webhooks/razorpay` with a secret (put it in `RAZORPAY_WEBHOOK_SECRET`), and tick the `subscription.*` events, `invoice.paid`, `invoice.expired`, `payment.failed`, `refund.created`, `refund.processed`, `refund.failed` and the `payment.dispute.*` events. Razorpay can't reach `localhost`: use an ngrok tunnel (`ngrok http <PORT>`; its free static domain keeps the URL fixed across restarts), or a deployed dev environment. Razorpay refuses some hostnames (`webhook.site`) and silently never delivers to others (Cloudflare quick tunnels, `*.trycloudflare.com`), so a webhook it accepts can still receive nothing. The ngrok window lists each delivery with its status.
- **Prices never change:** a Razorpay plan can't be edited, so a new price is a new row; deactivate the old one. Subscribers stay on the price they chose until it ends.
- **Emails:** the subscriber is emailed when the subscription becomes active, a renewal fails, it's stopped after the retries, they cancel, and it ends. Razorpay sends the receipts and GST invoices (`customer_notify: 1`). Every master account is emailed about each tier or price change.
- **Records:** `billing.plan_created`, `billing.plan_updated`, `billing.price_created`, `billing.price_deactivated` and `billing.payment_terms_changed` under the admin key's creator; `subscription.created`, `subscription.status_changed` (with `from`, `to` and the source), `subscription.cancel_requested`, `billing.invoice_issued`, `billing.invoice_paid`, `billing.invoice_expired`, `billing.invoice_cancelled` and `billing.seats_changed` under the subscriber (or the key's creator, for a change made with an admin key). `source: reconcile` means the hourly check found what a lost webhook should have said. Refunds are `billing.refund_created` and `billing.refund_updated` ([Billing support and refunds](#billing-support-and-refunds)).
- **Not yet:** upgrading or downgrading mid-period, and other countries and currencies (see the ROADMAP).

### Company plans: seats paid by invoice

A company tier (`accountType: COMPANY`) is priced per seat, and each period is paid in advance by a Razorpay invoice with the company's GSTIN. Invoices, not autopay, because Razorpay can't change the quantity of an Indian card or UPI subscription once its mandate is set up, and an invoice has no ₹15,000 autopay limit, so 5 seats and 3,000 seats are paid the same way. Only `COMPANY` accounts see company tiers, and only `INDIVIDUAL` accounts the others.

- **A seat** is one person in a live group of the company admin's live projects: the admin, each member, and each open invitation. One person in five groups holds one seat. Past the seats paid for, a new person is refused with `403 PLAN_LIMIT_REACHED` (`limit: seats`), and so is un-archiving a project or group that brings more people back; nobody already in is removed. `GET /workspace` shows `seats: { max, used }`.
- **Paying:** each invoice has an `order_id`, which the dashboard opens in Razorpay Checkout; Razorpay also emails it, and its link pays it too. Only Razorpay's word that it's paid (the `invoice.paid` webhook, or a fetch after Checkout) starts the plan, extends it or adds seats. The first invoice can be paid for 7 days; the plan's first period starts when it's paid.
- **More seats** are charged now for the days left in the period, today counted as a whole day, rounded to the paisa and at least ₹1: on day 26 of a 30-day month, 100 more seats at ₹99 cost 100 × ₹99 × 5/30 = ₹1,650. They're added when that invoice is paid. A newer request replaces an unpaid seats invoice.
- **Fewer seats** apply from the next period (`nextSeats`), never refunded, and never below the seats in use. Removing someone frees their seat at once for someone else.
- **Renewal:** an hourly job (`src/billing/company-billing.ts`, started from `main.ts`, skipped while Razorpay isn't configured) issues the next period's invoice `RENEWAL_NOTICE_DAYS` (7) before the period ends, for `nextSeats` if set. A period has one live invoice (a partial unique index), so the job is safe to run twice or on several instances. Paid ahead, the next period starts when the current one ends. Unpaid, the plan holds for the 3 days of grace (`PENDING`), then ends (`EXPIRED`) and the free plan's limits apply; nothing is deleted.
- **Payment terms** (`paymentTermsDays`, set with an admin key): each period starts on time and its invoice is due that many days after it's issued, and stays payable 30 days more. Overdue invoices are emailed once to every master account; nothing is switched off by itself.
- **Cancelling** stops further invoices, cancels an unpaid one for the next period, and ends the plan with its period.
- **Records:** every seat change is a `seatChange` row, and invoices are never deleted (GST records).

### Billing support and refunds

When a customer says "my money was cut and my plan didn't start", look the payment up first. Who returns the money depends on where it stopped:

| What happened                                                                                | Who returns it                                                               | What the gateway does                                                                                        |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| The payment failed, but the bank had debited the customer                                    | The bank, by itself (UPI: within T+1 by RBI rule; usually minutes)           | Records `payment.failed` for support                                                                         |
| The payment was authorised but never captured                                                | Razorpay, by itself (about 5 days)                                           | Nothing: subscription and invoice payments are captured automatically                                        |
| Captured, but the webhook was lost                                                           | Nobody: the plan is owed, not the money                                      | The hourly check (or **Re-sync**) asks Razorpay and starts the plan                                          |
| Captured for nothing: paid after the plan ended, or a checkout charged after it was replaced | **Cipherion**, through `POST /admin/billing/refunds` or Razorpay's dashboard | Raises an `UNSERVED_PAYMENT` alert, emailed to every master account. **Never refunds by itself**             |
| The customer's bank opened a chargeback                                                      | The bank takes it back; answer on Razorpay's dashboard                       | Records it, raises a `DISPUTE` alert, and refuses a refund of that payment (it would return the money twice) |

- **Asked before deciding:** before the gateway cancels or replaces a checkout, or ends a plan whose invoice is open, it fetches the real state from Razorpay (`settleInvoice()`, `fetchSubscription`). One paid with its webhook lost is applied instead, so the customer gets the plan rather than a second charge. A cancel Razorpay refuses because it was paid that moment is fetched again and applied; while Razorpay can't answer, nothing is ended. Subscribing again while an earlier checkout was just paid answers `409 SUBSCRIPTION_EXISTS`.
- **Reconciliation** (`src/billing/reconcile.ts`, hourly from `main.ts`, skipped while Razorpay isn't configured): every open invoice and unfinished autopay checkout older than 15 minutes is read from Razorpay and applied as the webhook would have been. An autopay checkout still unpaid after 8 days is cancelled. Once a day (the first run from 02:00 UTC) every autopay subscription is read too, with its charges. It never cancels an invoice or refunds anything, and it's safe to run twice or beside a webhook (the same locks and the same "older state is ignored" rule).
- **Alerts** (`billingAlert`): one per kind and payment, refund or dispute, however often it's found, and emailed once to every master account. `UNSERVED_PAYMENT` (`paid_after_end`, `paid_after_cancel`, `charged_then_cancelled`), `REFUND_FAILED`, `DISPUTE` (`dispute_open`, `dispute_lost`…). A refund with its `alertId` resolves it as `REFUNDED`; otherwise resolve it by hand.
- **Refunds** (`billingRefund`, `src/billing/refunds.ts`): always a person's decision, with an admin API key **and** a master account's email and password (`confirmPassword()`, with its wrong-password limit), so a leaked key alone can't refund. Only a captured payment that paid something the gateway issued, never more than what's left after earlier refunds (Razorpay's own count included), and never a disputed one. The row is written first (`requested`) and its id is Razorpay's `receipt`: a lost answer is found again by listing the payment's refunds, never by asking twice (`503 REFUND_UNCONFIRMED` if it can't be found: don't refund again, the webhook settles it). Normal speed (5–7 working days, no fee); the money can only go back to what paid. A refund never changes a plan. Refunds made on Razorpay's dashboard are recorded from their webhook (`source: PROVIDER_DASHBOARD`). The customer and every master account are emailed once, when it's confirmed; a failed refund raises `REFUND_FAILED`. Invoices show `refundedMinor`; an invoice paid after the gateway had cancelled it is `paid_late`.

| Method | Path                                             | Description                                                                                                                                                                           |
| ------ | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/api/v1/admin/billing/customers?email=`         | Or `?userId=`. One customer's subscriptions, invoices (with Razorpay's ids), refunds, alerts, disputes and the last 50 webhooks about them, failed payments included                  |
| `POST` | `/api/v1/admin/billing/customers/:userId/resync` | Reads the customer's open invoices and autopay subscriptions (with charges) from Razorpay and applies what's missing; returns `{ checked, changed, failed, customer }`                |
| `GET`  | `/api/v1/admin/billing/payments/:paymentId`      | A `pay_…` read from Razorpay now (no card, UPI or contact details), with its invoice, refunds, disputes, alerts and a `summary` of what to tell the customer                          |
| `GET`  | `/api/v1/admin/billing/alerts?status=open`       | `open` (default) or `all`, newest first, up to 200                                                                                                                                    |
| `POST` | `/api/v1/admin/billing/alerts/:alertId/resolve`  | `{ resolution: REACTIVATED \| DISMISSED, note? }`                                                                                                                                     |
| `POST` | `/api/v1/admin/billing/refunds`                  | `{ paymentId, amountMinor?, reason, note?, alertId?, approverEmail, password }`. `409` `PAYMENT_NOT_CAPTURED`, `PAYMENT_DISPUTED` or `REFUND_EXCEEDS_PAYMENT` (with `remainingMinor`) |
| `GET`  | `/api/v1/admin/billing/refunds`                  | Gateway and dashboard refunds, newest first, up to 200                                                                                                                                |

## Protecting routes

A global `AuthGuard` runs before every route. Without a valid session cookie the request is rejected with `401 Unauthorized`, so **new routes are protected by default**.

- `@Public()` on a route or controller lets requests through without a session. `GET /api/v1`, `/api/v1/auth/*`, `/api/v1/health` and `/api/v1/ready` are public.
- `@CurrentUser()` injects the signed-in user into a handler.
- After the deadline to accept the current Terms and Conditions, the guard also answers `403 TERMS_NOT_ACCEPTED` on every route without `@TermsExempt()` (see [Terms and Conditions](#terms-and-conditions)).

```ts
import { Controller, Get } from '@nestjs/common';
import { Public } from './auth/decorators/public.decorator.js';
import { CurrentUser } from './auth/decorators/current-user.decorator.js';
import type { AuthUser } from './auth/auth.types.js';

@Controller('example')
export class ExampleController {
  @Public()
  @Get('status')
  status() {
    return { ok: true }; // reachable without signing in
  }

  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return { id: user.id, email: user.email }; // 401 when signed out
  }
}
```

## Rate limits

Every limit is counted in Redis, per 60-second window. Over a limit, the answer is `429` with `Retry-After` (seconds) and `{ "statusCode": 429, "message": "Too many requests. Please wait a moment and try again." }`. Clients should wait that long and retry.

| Limit                                                                               | Applies to                                                                                                   | Keyed by                         | While Redis is down        |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------- | -------------------------- |
| 600 requests a minute                                                               | every route except `/api/v1/auth/*`, `/health`, `/ready` and `OPTIONS` preflights, before the session lookup | client IP                        | not enforced (logged once) |
| 60 writes a minute                                                                  | every `POST`, `PATCH`, `PUT` and `DELETE` in CipSeq and the Dashboard (`@RateLimit()`)                       | signed-in user                   | `503`                      |
| 100 requests a minute, tighter for email codes, the desktop code and desktop starts | `/api/v1/auth/*` (Better Auth's limiter, plus the desktop starts)                                            | client IP                        | `503`                      |
| 30 requests a minute                                                                | `GET /api/v1/admin/metrics`                                                                                  | admin API key                    | `503`                      |
| 5 custom ranges a minute                                                            | `?from=&to=` on both metrics routes                                                                          | admin API key, or master account | `503`                      |
| 5 wrong passwords in 15 minutes                                                     | the admin key routes                                                                                         | master account                   | `503`                      |

The client IP is a single-value `X-Forwarded-For` that is an IP address, otherwise the socket's address (`clientIp()`, `src/lib/client-ip.ts`). In production, Coolify's Traefik replaces any `X-Forwarded-For` a client sends with the client's real address. The engine listener (port 3443) has its own limits and uses the socket address.

Master accounts aren't exempt: these limits protect the service, not the plan. Add `@RateLimit()` to every new write route.

### Lifting the rate limits (staging)

For flood testing, an admin API key can lift every limit for a while, on a server whose environment has `RATE_LIMIT_BYPASS_ALLOWED=true` (a staging server). Anywhere else, production included, the route answers `403` and a switch left in a shared Redis is never read.

| Method | Path                        | Who              | Description                                                                                                                   |
| ------ | --------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/api/v1/admin/rate-limits` | An admin API key | `{ allowed, lifted, until, liftedByUserId, liftedWithKeyId }`                                                                 |
| `PUT`  | `/api/v1/admin/rate-limits` | An admin API key | `{ "lifted": true, "minutes": 30 }` (1–60, default 15) or `{ "lifted": false }`; `403` where not allowed, `503` without Redis |

- **What's lifted:** every limit in the table above (per IP, per user, Better Auth's, including sign-in and the email code routes, the admin key and metrics limits, desktop starts, wrong passwords), plus the engine listener's per-IP and per-device limits and the wrong-passphrase limit. Each asks `limitsLifted()` (`src/lib/limits-lifted.ts`) first.
- **What isn't:** each email code still allows 3 wrong tries (Better Auth fixes it at startup), and alert emails stay throttled, so a flood doesn't email every admin per request.
- **Always ends:** a Redis key with a TTL (`gateway:rate-limits-lifted`), read by every instance every 5 seconds; each instance restores the limits at the end time on its own. The terminal warns while they're lifted.
- **Records:** lifting and restoring are audited as `rate_limits.lifted` and `rate_limits.restored`, under the master account that created the key, and emailed to every master account; running out isn't. A lift while already lifted only moves the end time: it's audited but not emailed, so a script that lifts on every request can't flood the masters' inboxes.
- **Use a separate staging deployment,** with its own databases and Redis: a flood against the shared dev databases slows everyone's work.
- **Postman load test** (`postman/performance/`): import both collections and the environment, fill in `email`, `password` and `adminKey` in Postman (never in the file), send the setup collection's **Sign in** and **Lift rate limits** by hand, then run only **Gateway load test** in Postman's performance runner (or `postman performance run <collectionId> -e <environmentId>`). Send **Restore rate limits** afterwards. Start with about 100 virtual users: one machine running both the gateway and the load reaches its own limits first.

## Validation error format

Requests that fail DTO validation return `400 Bad Request` in this format:

```json
{
  "message": "Validation failed",
  "errors": [{ "property": "email", "constraints": ["email must be an email"] }]
}
```

---

## Deployment

**On Coolify:** the repository has a `Dockerfile` (Base Directory `/`, Dockerfile Location `/Dockerfile`). Put the certificate files in `/data/cipherion/gateway/` and mount that folder at `/certs`
(see [docs/environment.md](docs/environment.md)). The full guide, including Hostinger, AWS and Cloudflare, is `docs/deployment-guide.md` in the KMS repository.

**Migrations run on every container start.** The image's entrypoint, `scripts/entrypoint.sh`, applies both databases' migrations with `prisma migrate deploy` and then starts the gateway (`exec`, so the gateway is PID 1 and gets the platform's `SIGTERM`). There's nothing to run by hand per release.

- **Retries:** each database is tried `MIGRATE_ATTEMPTS` times (default 5), `MIGRATE_RETRY_SECONDS` apart (default 5), for a database that starts just after the gateway.
- **Exit codes:** `1` if `DATABASE_URL` or `CIPSEQ_DATABASE_URL` is missing, `20` if the auth database's migrations fail, `21` if the CipSeq database's do. The gateway never starts on an old schema. After that, the gateway's own codes apply (`10`–`14`, see [Startup checks](#5-startup-checks-and-connection-logs)).
- **Several replicas:** safe. `migrate deploy` takes a Postgres advisory lock, so each migration is applied once.
- **`SKIP_MIGRATIONS=true`** skips both steps, for a platform that runs migrations as a separate release job.
- **Health check:** the image checks `GET /api/v1/health` every 30 seconds, after a 90-second start period that covers the migrations and the dependency checks.
- `npm run users:migrate-ids` is a one-off and is never run by the entrypoint.

Without Docker:

1. Set `NODE_ENV=production` and provide every required variable through the host's environment or `.env.prod`.
2. Install dependencies, generate the client and build:
   ```bash
   npm ci
   npm run db:generate
   npm run build
   ```
3. Apply migrations to both databases and start the gateway, with the same script the image uses:
   ```bash
   NODE_ENV=production ./scripts/entrypoint.sh
   ```
   Or by hand: `NODE_ENV=production npm run db:deploy`, then `npm run start:prod`. Use `migrate deploy` in production, never `migrate dev`.

**Production checklist**

- `BETTER_AUTH_SECRET` is unique for each environment and at least 32 characters long.
- `BETTER_AUTH_URL` uses `https://`. Secure cookies are turned on automatically when `NODE_ENV=production`.
- `AUTH_TRUSTED_ORIGINS` lists only the real dashboard and client origins.
- `REDIS_URL` points to a managed or replicated Redis over TLS. Startup is refused unless it uses `rediss://` when `NODE_ENV=production`. Auth requests answer `503` while Redis is unreachable.
- Redis requires authentication: a dedicated ACL user with a strong password in the URL, e.g. `rediss://gateway:<password>@redis.internal:6380`. Never use the passwordless `default` user.
- Redis is reachable only from the gateway's private network (VPC / security group / firewall); port 6379/6380 is never exposed to the public internet.
- The KMS is reachable only from the gateway's private network. Each environment has its own gateway client certificate for mTLS; the private key file is readable only by the gateway's user and never committed. Rotate the client certificate before it expires.
- `CIPSEQ_DATABASE_URL` points to a different database from `DATABASE_URL` (startup is refused otherwise). CipSeq holds key material, so preferably give it its own database user too, with access to that database only.
- The CipSeq database has backups and point-in-time recovery, with a tested restore. The KMS is stateless, so this database holds the only copy of the wrapped keys: losing it makes the encrypted data unrecoverable.
- `EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_USER`, `EMAIL_PASS` and `EMAIL_FROM` point to a real SMTP provider, the connection uses TLS (port 465, or STARTTLS on 587; the gateway refuses anything else in production), and `EMAIL_FROM` is an address the provider is allowed to send from (SPF and DKIM set up for its domain), so verification and reset emails don't land in spam.
- `AUTH_TRUSTED_ORIGINS` includes the frontend pages that verification, reset and Google/GitHub sign-in redirect to.
- Google and GitHub OAuth apps, if used, have the production redirect URIs (`<BETTER_AUTH_URL>/api/v1/auth/callback/google` and `/github`).
- CipSeq backups are protected and expire on a schedule. A backup from before a rotation still opens with the old passphrase and holds the old group keys, so after rotating because of a leak, old backups stay a risk until they expire.
- `NODE_ENV=production` is set, which also turns off the API docs (`/api/v1/docs`) and Better Auth's schema endpoint.
- The orchestrator restarts the gateway when it exits (it exits with 10–14 if a database, Redis, the KMS or the SMTP server is unreachable at startup), and starts them before the gateway.
- The load balancer or orchestrator uses `/api/v1/health` as the liveness probe and `/api/v1/ready` as the readiness probe, so instances stop receiving traffic while either database, Redis or the KMS is unreachable.
- If you want tracing, `OBSERVE_APP_KEY` and `OBSERVE_APP_SECRET` are both set (see [Observability](#observability) for what it costs).

## Observability

The gateway can send traces to NestJS Observe under the service ID `Cipherion-API_Gateway`. It's loaded only when `OBSERVE_APP_KEY` and `OBSERVE_APP_SECRET` are both set, because it records every database query: about a third of the CPU of a workspace load. To connect it locally:

```bash
npx @nestjs/observe link
```

In production, set both in the environment. It sends request and query details to an outside service, so check what it sends first.

---

## Roadmap and changelog

- Planned and completed work: [ROADMAP.md](ROADMAP.md)
- Release notes: [CHANGELOG.md](CHANGELOG.md)

## Contributing

Branch from `dev` (`feature/<name>`, `fix/<name>`), use [Conventional Commits](https://www.conventionalcommits.org), and open PRs into `dev`. Agent workflow rules are in [AGENTS.md](AGENTS.md).

## License

UNLICENSED. Proprietary to OneBoat Solutions. All rights reserved.
