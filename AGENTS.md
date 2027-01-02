# AGENTS.md

Instructions for AI coding agents (Claude Code, Codex, Windsurf, Cursor, etc.) working in this repository.

## Project

**Cipherion API Gateway** is the unified API gateway for the Cipherion product suite. It hosts the Dashboard and CipSeq backends as Nest modules; CipSeq delegates all crypto to the Cipherion KMS over gRPC with mutual TLS and has its own PostgreSQL database. EnQrypt and Zentriq are deferred. See [README.md](README.md) for architecture and setup.

- NestJS 12 on the Fastify adapter, TypeScript, ESM (`"type": "module"`; relative imports use the `.js` extension)
- Two PostgreSQL databases through Prisma ORM 7 (`@prisma/adapter-pg`), each with its own schema, config, migrations and generated client (never edit generated code by hand):
  - auth (users, sessions, settings): `prisma/schema.prisma`, `prisma7.config.ts`, client `src/generated/prisma`, used through `src/lib/prisma.ts`
  - CipSeq (projects, groups, keys, invitations, devices, audit, billing): `prisma/cipseq/schema.prisma`, `prisma7.cipseq.config.ts`, client `src/generated/cipseq`, used through `src/lib/cipseq-prisma.ts`. No foreign keys to the auth database: reference users by the Better Auth user id. The CipSeq migrations have hand-written partial unique indexes that the schema can't express, so create such a migration with `--create-only` and add them before applying it
  - Each database has one `pg` pool, exported from its `src/lib/*prisma.ts` file and watched by `src/lib/database-watch.ts`. Don't create other pools or Prisma clients
- Container start: `scripts/entrypoint.sh` (the Dockerfile's `ENTRYPOINT`) applies both databases' migrations with `prisma migrate deploy` (exit 20 auth, 21 CipSeq; `SKIP_MIGRATIONS`, `MIGRATE_ATTEMPTS`, `MIGRATE_RETRY_SECONDS`), then `exec`s the command, so the gateway stays PID 1 and gets `SIGTERM`. A new step at container start goes there, before the final `exec`; keep it POSIX `sh` and never print a connection URL
- Startup and connection events: `src/main.ts` runs `checkDependenciesOnStartup()` (`src/lib/startup-checks.ts`) before Nest starts. Both databases, Redis and the KMS must answer, or the process exits with 10, 11, 12 or 13 (`EXIT_CODES`); 1 stays for invalid configuration, and 14 was SMTP, so don't reuse it. A new dependency the gateway can't work without gets a check there and an exit code. SMTP never stops startup: `mailer.startWatch()` checks it in the background, and every email sent or failed updates its status, so it logs in to the provider only after 30 minutes without an email, or every 5 minutes while down. `/ready` shows that status as `smtp` (`mailer.status()`, our own words, never the provider's message), and it never changes the probe's `status`. After startup, watchers report every failure and success to `src/lib/connection-events.ts`, the only place that logs a lost or restored connection (once each way) and records it. Infrastructure events go only to the auth database's `systemEvent` table, through `src/lib/system-events.ts`, never to CipSeq's `auditEvent`, which is for what users do. `/ready` reports but never logs
- Cipherion KMS over gRPC with mutual TLS: contract in `proto/kms/v1/` (copied from the KMS, don't edit it here), typed client generated into `src/generated/kms` (never edit by hand), shared client in `src/lib/kms.ts`. Call RPCs only through `kmsCall()` in `src/kms/kms-call.ts` (deadline + gRPC→HTTP mapping), never retry them, and never log KMS request data (it carries passphrases and key material)
- CipSeq writes: call the KMS first, outside any transaction, then commit the change and its `auditEvent()` (`src/cipseq/audit.ts`) in one `cipseqPrisma.$transaction`. The KMS is stateless, so the database holds the only copy of the wrapped keys. Never return wrapped keys or salts, and never store or audit a passphrase. An RPC that checks a passphrase goes in `PASSPHRASE_CHECKING_METHODS` (`src/kms/kms-call.ts`), and its endpoint runs inside `withPassphraseAttempt()` (`src/cipseq/with-passphrase-attempt.ts`). A project has one admin (`Project.adminUserId`) and no direct members: anyone else reaches it only through a group. Only that admin writes to the project and its groups, except that a group's one `ACTING_ADMIN` can invite to it (with the admin's approval) and revoke members and devices from it; check access with `src/cipseq/project-access.ts` and `src/cipseq/group-access.ts`. Revoking never rotates keys or needs a passphrase (`src/cipseq/revocations.ts`); instead every revocation path goes through `closeDeviceAccess()`, whose first write raises a `keyRotationRecommendation` for the project admin (shown as `KEY_ROTATION_RECOMMENDED` in `GET /workspace` until the key is rotated past the device's version), so a new revocation path must use it too. Device envelopes are created by a background job in `src/cipseq/device-envelopes.ts`, which holds the passphrase in memory only, and its state is in `src/cipseq/envelope-jobs.ts`. New data for the signed-in user's first load also goes in `GET /workspace` (`src/workspace/`), scoped to what they're a part of
- Archive and delete (projects and groups): `archivedAt` means not live, and a permanently deleted row (`deletedAt`) is archived too, so a query for live rows filters `archivedAt: null` only. Archiving keeps everything; only the project admin sees archived items (`findProjectForAdmin` / `findGroupForAdmin` with `includeArchived`), and un-archiving re-checks the free plan. `DELETE` is permanent: it needs `confirmName`, removes keys, envelopes, members, invitations, approvals and jobs through `src/cipseq/deletions.ts`, and keeps the row with its name, because `envelopeDelivery` and the audit trail refer to it. A device deleted by its owner keeps its row and revoked certificates for the same reason (`deletedAt` hides it). A new table that references a project, group or device gets cleared in `deletions.ts`. Project and group audit events carry the `name` at that moment
- Engine listener: a second Nest app on its own TLS port, in `src/engine/`, for the engine on each device. Mount a route there only by adding it to `EngineModule`, never `AuthModule` or `DevicesController`. Identity comes only from the TLS socket (`device-peer.ts`), and `socket.authorized` plus the database check in `checkCertificate()` must both pass on every request. Use `@CertificateOnly()` or `@SessionAndCertificate()`, not a bare `@Public()`. Document each engine route with `EngineRoute()` (`src/engine/engine-docs.ts`) and `@ApiProperty` on its DTOs: `src/openapi.ts` lists them in the console port's `/docs` under the `engine` tag, and the engine port serves no docs. Inside an interactive transaction, pass its `tx` to `auditEvent()`, and return refusals instead of throwing them, or the attempt count rolls back. Any change to a device's status or certificates takes `lockDevice()` (`src/cipseq/device-lock.ts`) first. Never add a setting that turns certificate checks off, and never add a field to the four-field certificate response or the engine port's four-field registration response (`EngineDeviceResponse`) without a coordinated engine release: installed engines refuse unknown fields. Docs are in `docs/`
- Metrics (`src/cipseq/metrics.ts`): encryptions and decryptions are counted only from `envelopeDelivery`, never from audit rows. Every successful delivery writes one, with its `device.envelope_delivered` audit row and the same `requestId`, in the delivery's transaction. Metrics queries are `$queryRaw` tagged templates (column names only from a whitelist), and buckets are in UTC with every bucket present. Anything the caller can't see answers `404`, like an unknown id
- Operation audit (`src/cipseq/operation-audit.ts`, README "Operation audit"): the engine's own `requestId` keys the delivery row, and its result updates that row. Refused fetches never write a row, so every `envelopeDelivery` row stays one delivered operation. A repeated fetch (same device, same body) returns the same answer without a new row; anything else under that id is `409`. The engine's values (`dataKind`, `mimeType`, `sizeBytes`, `itemHash`, the result) are device claims: never use them for authorization or billing, and never log them. Item history is only for the group's admins, in POST bodies, never URLs
- Refused access (`src/cipseq/access-refusals.ts`, README "Refused access"): a refused attempt by a known device goes to `accessRefusal`, never `envelopeDelivery`, through `recordGroupRefusal()` (a device not approved for a live group, in `deliver()`'s transaction) or `noteRemovedDeviceAttempt()` (a revoked, deleted or lost device, from the engine listener's `onResponse` hook, because the session guard answers `401` before the certificate is looked at). Both write under the device lock, audit `device.access_refused` without the `itemHash`, and add to one open `accessRefusalNotice` per recipient, device and group. Emails go through `sendAccessAlerts()` only after the commit, throttled with `countInWindow()`. Device delete saves the groups it was in (`saveFormerGroups()`) before removing its approvals, so its former groups' admins can still be alerted
- Account type (`accountProfile` in the auth database, `src/dashboard/account-type.ts`): `INDIVIDUAL` or `COMPANY`, for choosing a subscription tier. It's set once through `setAccountType()` (a different type answers `409`); read it with `loadAccountType()`, never by switching on a missing row elsewhere. A hand-written CHECK keeps `companyName` set exactly for `COMPANY`. Changes are audited as `account.type_set` and `account.company_renamed` in CipSeq's `auditEvent`, after the auth-database write commits (two databases, no shared transaction): a failed audit write is logged, not thrown. Don't log account changes to the console. The phone number (`userContact`, `src/dashboard/contact.ts`, format in `phone-number.ts`) is set through `PATCH /dashboard/profile` and required only to pay for a plan (`409 PHONE_REQUIRED`), never for the free plan; never log it or put it in an audit row
- Free plan and master accounts (`src/cipseq/plan-limits.ts`): every account except a master is limited by its plan. The free plan is a `billingPlan` row with code `free` (`freePlan()` in `src/billing/paid-plan.ts`, cached like `paidPlanFor()`), edited from the admin dashboard like any tier but never deactivated or priced (`409 FREE_PLAN_FIXED`); `ensureFreePlan()` creates it at startup from the `FREE_PLAN_MAX_*` variables only when it's missing. Master accounts are the auth database's `masterAccount` table (verified addresses only), added and removed with `/admin/masters` (`src/master/master-accounts.ts`), audited as `master.*` after the auth write commits and emailed to every master. `isMaster()` stays synchronous: it reads an in-memory list loaded in `main.ts` before Nest starts and refreshed every 30 seconds; `MASTER_EMAILS` only fills an empty table. Tests set the list with `useMasterEmailsForTests()` and the free limits with `FREE_PLAN_OVERRIDE`, never through the shared database. A new limit or a new route that creates a limited thing goes through an `assert*Allowed()` there: once before any KMS call or passphrase attempt, then again with `tx` inside an interactive `$transaction` that also writes the row, so `lockPlan()` makes count-then-write safe. Refusals are `403` with `code: PLAN_LIMIT_REACHED`; on the engine routes they're returned, not thrown (`usageRefusal()`). Group and people limits follow the project admin's plan, the rest the caller's. The only master web route is `GET /master/metrics` (`src/master/`, behind `@MasterOnly()`, which answers `404` to everyone else); don't add others: anything else for running the platform is an `/admin` route with an admin API key. Users are never told master accounts exist: a user's own view of their plan (`GET /workspace`, `GET /dashboard/billing`) goes through `ownPlanLimits()` / `UNLIMITED_PLAN`, so only a master gets the `master` field and its plan reads `unlimited`; never put "master" in a user-facing response or message. `GET /master/metrics` serves the stored `masterMetricsSnapshot` row, refreshed at each 6-hour UTC boundary by `src/master/master-metrics-snapshot.ts` (started from `main.ts`); add a new metric to `masterMetrics()`, never to the controller, and e2e tests call `refreshMasterMetrics()` before reading it. e2e tests run with the limits lifted through `FREE_PLAN_OVERRIDE` (`test/setup-e2e.ts`); `test/plan-limits.e2e-spec.ts` sets the defaults back. A user's profile for the admin dashboard (`GET /admin/users/:userId`, admin key only) is built only in `userProfile()` (`src/master/user-profile.ts`): names and ids, never the phone number, keys or envelopes. The user list (`GET /admin/users`, admin key only) is built only in `listUsers()` (`src/admin/user-list.ts`): keyset pages (sort column, then id) with an opaque cursor, and each page's plans and counts read in one query per part, never per user; a user's tier for many users comes from `paidTiers()`, which shares `liveSubscriptionWhere()` with `paidPlanFor()`
- Platform statistics and admin API keys (README "Platform statistics", "Admin API keys"): `GET /master/metrics` (session, master account) and `GET /admin/metrics` (`@AdminKeyOnly()`, `src/admin/`) return the same response through `metricsFor()` (`src/master/metrics-query.ts`). Add a statistic to `platformStats()` (`src/master/platform-stats.ts`), rebuild it in `reviveStats()`, and raise `SNAPSHOT_VERSION` when the stored shape changes. Every request on both ports is counted by `src/lib/request-stats.ts` by route template (never the path); a new route is counted automatically, and the exclusions are listed there. Admin keys are managed only from the server with `npm run admin-keys` (`src/cli/admin-keys.ts`, on behalf of a master account named with `--as`), never through a web route, so a leaked key or session can't make another; only a key's SHA-256 is stored, and a key is never logged, audited or emailed (the command prints a new key once, on stdout)
- Debug mode (README "Debug mode"): an admin API key (`/admin/debug`) turns it on for 1 to 60 minutes, and then every request on both ports is printed by `debugRequestHook()` (`src/lib/debug-requests.ts`), registered next to `requestStatsHook()`. The switch is a Redis key with a TTL, managed only in `src/master/debug-mode.ts` (audited as `debug.*`, emailed to every master account); each instance reads it every 5 seconds and stops at its end time on its own. A printed line is built only by `debugLine()`: never add a body, header, cookie, query string, token or email to it, and a new route whose path parameter could hold one (beyond `email`, `token`, `code`) gets its name added to `HIDDEN_PARAMS`
- Terms and Conditions (`src/terms/`, README "Terms and Conditions"): versions live in the auth database and are never edited (an update is a new version), published only through `/admin/terms` with an admin API key, each one audited as `terms.published` and emailed to every master account. The `AuthGuard` calls `assertTermsAccepted()` on every signed-in route on both ports; past the deadline a route answers `403 TERMS_NOT_ACCEPTED` unless it has `@TermsExempt()`, which only the workspace and the terms routes get. Keep the check cheap: it reads the cached current version, and the acceptance only after the deadline. e2e tests run with `TERMS_CHECKS.enabled = false` (`test/setup-e2e.ts`); `test/terms.e2e-spec.ts` turns it on and removes every version it publishes, because the dev database is shared
- Billing (`src/billing/`, README "Billing"): paid tiers in the CipSeq database, managed only through `/admin/billing` with an admin API key (audited as `billing.*` and emailed to every master account), paid through Razorpay subscriptions. Talk to a payment provider only through the `BillingProviderClient` interface (`src/billing/billing-provider.ts`; Razorpay in `razorpay.ts`): call it first, outside any transaction, and never retry a create. A subscription's status changes only from the provider's own state (a signed webhook, or a fetch from its API), never from what the browser sends; apply it with `applySubscriptionState()` / `handleWebhook()`, which lock the subscription, ignore older states and store each webhook's event id in the same transaction. A price is never edited: a new price is a new row. Limit checks read the tier through `effectivePlan()` (`src/cipseq/plan-limits.ts`) and `paidPlanFor()` (`src/billing/paid-plan.ts`, cached 30 seconds; clear it with `clearPaidPlanCache()` after any change); the free plan is a tier row too (`freePlan()`), and `clearPaidPlanCache()` with no user id clears it. Never log or store the `RAZORPAY_*` secrets, a webhook payload, a provider response body, card or UPI details; log ids, statuses and the provider's error code. The webhook needs `rawBody: true` on the app (`src/main.ts`, and `test/billing.e2e-spec.ts`, which fakes Razorpay's API through `fetch`)
- Company plans (`src/billing/company-billing.ts`, `seats.ts`, README "Company plans"): company tiers are per seat and paid by Razorpay invoices, never autopay (Razorpay can't change an Indian subscription's quantity). A seat is one person in a live group of the admin's live projects (`seatHolders()`); count seats only there. A new route that adds people goes through `assertPersonAllowed()` with the person, and one that brings people back through `seatCheckAround()`; the `seats` lock is always taken after the group lock. Only a paid invoice (`applyInvoiceState()`, from the webhook or a fetch after Checkout) starts or extends a period or adds seats; fewer seats wait for the next period (`nextSeats`). Every seat change writes a `seatChange` row; invoices and seat changes are never deleted. The renewal job (`runInvoiceRenewals()`, hourly from `main.ts`) must stay safe to run twice: a period has one live invoice (a partial unique index) and each change takes the subscription's lock. e2e tests: `test/company-billing.e2e-spec.ts`
- Reconciliation and refunds (`src/billing/reconcile.ts`, `refunds.ts`, `alerts.ts`, `support.ts`, README "Billing support and refunds"): never cancel an invoice or replace a checkout on the gateway's own records. Ask the provider first (`settleInvoice()` for invoices, `fetchSubscription` for autopay), apply what it says, and throw rather than guess while it can't answer. A captured payment the gateway can't serve raises an alert with `raiseAlert()` inside the transaction that found it (`createMany` with `skipDuplicates`, never a caught unique violation, which would abort the transaction) and `notifyAlert()` after the commit; never only a log line. The gateway never refunds by itself: a refund needs an admin API key and a master account's password, writes its `billingRefund` row before calling the provider, and sends the row id as the `receipt`, so a lost answer is found with `listPaymentRefunds()`, never by creating it again. A refund never changes a plan. The reconciliation job (`runReconciliation()`, hourly from `main.ts`) applies everything through the same functions as the webhook, with `source: 'reconcile'`. e2e tests: `test/billing-reconciliation.e2e-spec.ts`
- Better Auth for authentication ([src/auth.ts](src/auth.ts)). Email sign-in requires a verified email. Keep `advanced.disableOriginCheck: false`: Better Auth otherwise skips its origin, callback URL and CSRF checks when `NODE_ENV=test`. e2e tests that need a signed-in user use `signUpVerified()` (`test/helpers/users.ts`)
- Rate limits on the main app (`src/lib/rate-limit.ts`): every new `POST`, `PATCH`, `PUT` or `DELETE` route gets `@RateLimit()` (`src/lib/rate-limit.guard.ts`, 60 writes a minute per user, fails closed with `503`), and every request passes the per-IP hook (`src/lib/ip-rate-limit.ts`, 600 a minute, lets requests through while Redis is down). Count with `countInWindow()`, never a new Redis script, and read a client IP only through `clientIp()` (`src/lib/client-ip.ts`). Every limit, a new one included, returns early while `limitsLifted()` (`src/lib/limits-lifted.ts`) is true: an admin API key lifts them all for flood testing with `PUT /admin/rate-limits` (`src/admin/rate-limit-switch.ts`), only where `RATE_LIMIT_BYPASS_ALLOWED=true` (staging, never production); notification throttles (alert emails) aren't limits and stay on. e2e tests run with the limits lifted (`test/setup-e2e.ts`); `test/rate-limits.e2e-spec.ts` sets the defaults back
- Email: send only through `mailer.send()` (`src/lib/mailer.ts`), never awaited by a request and never from anywhere else (it waits up to 45 seconds for a slow provider and tries once more after a connection error, so don't add another retry), with templates in `src/auth/emails.ts` (escape anything a user typed). Never log an email address, code, link or token; log the user id and error code. Verification and password reset use 6-digit codes from Better Auth's `emailOTP` plugin, never links: don't set `emailVerification.sendVerificationEmail` or `emailAndPassword.sendResetPassword` (ours would silently win over the plugin's and send links), and keep the link routes and unused plugin routes in `DISABLED_AUTH_PATHS` (`src/auth.ts`). `test/setup-e2e.ts` replaces the mailer in e2e tests, which read codes from its calls
- Environment validated with Joi in [src/config/env.schema.ts](src/config/env.schema.ts)

### Commands

```bash
npm run start:dev                                   # run in watch mode
npm run build                                       # compile
npm run lint                                        # oxlint (type-aware)
npm run format                                      # prettier
npm run test                                        # unit tests (vitest)
npm run test:e2e                                    # e2e tests (need the KMS running locally)
npm run db:generate                                 # regenerate both Prisma clients
npm run db:studio                                   # Prisma Studio, auth database (:5555)
npm run db:studio:cipseq                            # Prisma Studio, CipSeq database (:5556)
npm run proto:generate                              # regenerate the KMS gRPC client after a .proto change
npm run users:migrate-ids                           # one-off: move pre-UUID user ids to UUID v4 (dry run; -- --apply)
npx prisma migrate dev --name <name> --config prisma7.config.ts          # auth database
npx prisma migrate dev --name <name> --config prisma7.cipseq.config.ts   # CipSeq database
```

Always pass `--config` to Prisma commands: `prisma7.config.ts` for the auth database, `prisma7.cipseq.config.ts` for CipSeq.

### Conventions

- Add every new environment variable to the Joi schema in `src/config/env.schema.ts`, to `.env.example` and to the variables table in `README.md`.
- Never commit `.env`, `.env.dev`, `.env.prod` or secrets.
- Never pass a `logger` option to a second `NestFactory.create` (such as the docs-only engine app in `src/openapi.ts`): Nest applies it to the shared `Logger`, so `logger: false` silences the whole gateway. Build such an app inside `withQuietNestApp()` (`src/lib/quiet-nest-app.ts`); `test/startup-logging.e2e-spec.ts` checks it.
- Run `npm run lint` and `npm run test` before calling a change finished.

---

## Workflow

### Branches

- `main`: production
- `dev`: integration branch; every feature PR targets `dev`
- `feature/<short-name>`, `fix/<short-name>`, `chore/<short-name>`: work branches, created from `dev`

### After each change or iteration

1. Make the change and tell the user what was done.
2. **Wait for the user to approve it** (e.g. "ok", "approved", "looks good", "done", "next").
3. Once it is approved, record it straight away:
   - **CHANGELOG.md**: add an entry under `## [Unreleased]` in the right group (`Added`, `Changed`, `Fixed`, `Removed`, `Security`, `Deprecated`).
   - **ROADMAP.md**: mark the matching item done (`- [x]`). If the work wasn't on the roadmap, add it as done in the right section, and add any follow-up work you found as new unchecked items.
4. Don't change CHANGELOG or ROADMAP for work the user hasn't approved, or has rejected.

### Commit shorthand: `cm`

When the user types **`cm`** (or asks "give me commit message", "commit message", "ready to commit", "wrap up"):

1. **Review everything on the branch.** Run `git status`, `git diff dev...HEAD` and `git diff` (plus staged changes) to see all work since the branch left `dev`.
2. **Bring the docs up to date** where it applies:
   - `CHANGELOG.md`: every approved change is listed under `[Unreleased]`.
   - `ROADMAP.md`: finished items are checked.
   - `README.md`: setup steps, environment variables, scripts, architecture, endpoints or status changed by this work are reflected.
   - `.env.example`: contains every new environment variable.
   - `AGENTS.md`: commands or conventions changed by this work are updated.
3. **Give the user** the output below. Don't commit, push or open the PR unless the user explicitly asks.

````markdown
### Commit message

```
<type>(<scope>): <imperative summary, max 72 chars>

- <what changed and why>
- <what changed and why>
```

### PR title

```
<type>(<scope>): <summary>
```

### PR description (`feature/<name>` → `dev`)

```markdown
## Summary

<1–3 sentences on what this PR does and why>

## Changes

- <change>
- <change>

## How to test

1. <step>
2. <step>

## Checklist

- [ ] Lint and tests pass
- [ ] CHANGELOG.md updated
- [ ] ROADMAP.md updated
- [ ] README.md / .env.example updated (if applicable)
- [ ] Migrations included (if schema changed)

## Notes

<breaking changes, new env vars, migrations, follow-ups — or "None">
```
````

**Commit message rules** ([Conventional Commits](https://www.conventionalcommits.org)):

- Types: `feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `style`, `revert`
- Scope: the affected area, such as `auth`, `gateway`, `dashboard`, `cipseq`, `kms`, `enqrypt`, `zentriq`, `prisma`, `config` or `setup`
- Summary: imperative mood, lowercase, no trailing period
- Put `BREAKING CHANGE:` in the body when behaviour or the API changes in a way that isn't backward compatible
