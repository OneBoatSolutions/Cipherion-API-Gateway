# Roadmap

`- [x]` done · `- [ ]` planned

## Foundation

- [x] NestJS + Fastify project setup
- [x] Environment validation (Joi)
- [x] Global request validation pipe
- [x] Prisma ORM 7 + PostgreSQL
- [x] Better Auth configuration
- [x] NestJS Observe instrumentation
- [x] README and agent workflow docs
- [x] Add `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` to `.env.example`
- [x] Add `dotenv` to dev dependencies (needed by `prisma7.config.ts`)
- [x] Initial database migration
- [x] Validate auth environment variables with Joi
- [x] Remove unused files and dependencies
- [x] Redis for session caching and rate limiting
- [x] Require TLS (`rediss://`) for Redis in production
- [x] Fail fast with `503` when Redis is unreachable, and log outages through the Nest logger
- [ ] Use Redis for business-logic caching
- [ ] Keep sessions working through PostgreSQL during a Redis outage (reads and writes fall back, revocation and rate limiting stay strict)
- [ ] Drop the unused `RateLimit` table (rate limits now live in Redis)
- [ ] Bump `joi` to 18.3.1 (GHSA-4528-x5fx-h6hg, not used by our code)

## Auth

- [x] Load env before `auth.ts` / `lib/prisma.ts` are imported (they read `process.env` at import time)
- [x] Mount the Better Auth handler on the gateway (`/api/v1/auth/*`)
- [x] CORS for trusted origins
- [x] Auth guard for protected routes (`@Public()`, `@CurrentUser()`)
- [x] Email sending over SMTP, with Mailpit locally
- [x] Email verification, required before email sign-in
- [x] Password reset by email (ends every session and marks the email verified)
- [x] Change password signs out every other session and emails the owner
- [x] Google and GitHub sign-in (optional; only joins verified accounts)
- [x] Branded verification, reset and password changed emails
- [x] Google and GitHub sign-in for the CipSeQ desktop agent (loopback redirect, PKCE-bound one-time code)
- [ ] Change email address, verifying the new one first (Better Auth's `/change-email` is off; the README no longer claims it works)
- [ ] Delete account: password and an email link, end every session; in CipSeq remove group memberships, revoke devices and certificates, cancel invitations and approvals, stop jobs; keep audit events under the old id; decide what happens to projects the user is admin of (refuse until handed over, or delete them), which probably needs project admin handover first. Write an `account.deleted` audit row, which the master metrics count. Decide, with legal input, whether to keep a minimal identity record (user id, name, email, when deleted) for lawful requests, and for how long
- [ ] Add the hosted frontend's origin to `AUTH_TRUSTED_ORIGINS` once it's deployed
- [x] Per-client rate limits behind the proxy: Traefik passes the real client IP and drops forged `X-Forwarded-For` (tested against production), and every limit reads it through `clientIp()`
- [x] Lift every rate limit for flood testing with an admin API key (`/admin/rate-limits`), only where `RATE_LIMIT_BYPASS_ALLOWED=true` (staging), for 1 to 60 minutes, then on again by itself; audited and emailed to every master account
- [ ] Rate limiting against floods from many IPs needs a proxy or WAF in front of the gateway (every limit here is per IP or per user)
- [ ] `TRUSTED_PROXIES` (trust `X-Forwarded-For` only from named proxies, such as `coolify-proxy`), if an untrusted app ever shares the proxy's Docker network: today any container on the `coolify` network could reach port 3000 and forge the header
- [ ] API keys for service-to-service and programmatic clients
- [ ] Separate `.env.test` database for e2e tests (they currently use the `.env.dev` database)

## Dashboard

- [x] Profile (`GET`/`PATCH /api/v1/dashboard/profile`)
- [x] Settings: timezone, locale, in-app security alerts (`GET`/`PATCH /api/v1/dashboard/settings`)
- [ ] Reject `null` on `PATCH` routes (`@IsOptional()` lets it through; projects use `@ValidateIf`)
- [ ] Account activity: last login, last CipSeq operation and its time
- [x] Account type, individual or company with a company name, set once (`PUT /dashboard/account-type`), shown in profile, settings and `/workspace`
- [x] Free-plan limits until there's billing (1 project, 2 groups per project, 3 people per group, 1 device, 500 encryptions and 500 decryptions a month), each set in the environment, with usage in `/workspace`
- [x] Master accounts (`MASTER_EMAILS`) without limits, and platform metrics for them (`GET /api/v1/master/metrics`) in 6-hour, daily, weekly and monthly buckets
- [x] Billing/subscription: paid tiers through Razorpay subscriptions (INR, monthly or yearly, cancel at period end), with tiers, limits and prices managed with an admin API key, signed webhooks, GST details, and the account type and a phone number required before paying. Paid tiers set the limits; the free plan stays on the environment variables
- [x] Phone number on the profile (`PATCH /dashboard/profile`), required only to pay for a plan
- [x] Company plans per seat, paid by invoice (Razorpay can't change the seat count of a subscription in India): seats counted across the company's groups, prorated invoices for added seats (today counted), fewer seats from the next period, a renewal job with 3 days of grace, negotiated prices and payment terms set with an admin API key
- [ ] Autopay for company plans, if Razorpay ever allows changing a subscription's quantity in India
- [ ] Offer to add seats from the invitation screen when the seats are full
- [x] Refund a payment the gateway can't serve (such as a company invoice paid after its plan ended): it raises an alert emailed to the master accounts, and an admin refunds it with an admin API key and a master account's password
- [x] Re-check Razorpay before cancelling, replacing or ending anything (`settleInvoice()`), so a checkout paid in another tab is applied instead of charged twice
- [x] Admin support routes: one customer's billing, a payment looked up live from Razorpay, re-sync, alerts and refunds
- [x] Refund, failed-payment and dispute webhooks; `refundedMinor` on the user's invoices
- [ ] Reactivate a plan from an alert, as an alternative to refunding (today an alert is resolved as `REACTIVATED` by hand)
- [ ] End the plan when a payment is refunded in full (a refund moves money only today)
- [ ] Automatic refunds for clear cases, such as a duplicate payment for the same period
- [ ] Answer disputes from the gateway (evidence upload, accept), instead of only alerting on them
- [x] The free tier as a `billingPlan` row (code `free`), with its limits changed from the admin dashboard; the `FREE_PLAN_MAX_*` variables only create it
- [ ] Upgrade and downgrade between tiers, with proration
- [ ] A payment provider for customers outside India, in their currencies
- [x] A daily check of subscriptions against Razorpay, in case a webhook is lost (plus an hourly check of open invoices and unpaid checkouts, and a per-customer re-sync)
- [ ] Bank transfer (NEFT/RTGS) on invoices through Razorpay Smart Collect
- [ ] Verify phone numbers with a code
- [x] Master metrics served from a snapshot refreshed every 6 hours (00:00, 06:00, 12:00, 18:00 UTC), so the endpoint answers at once
- [ ] An "all time" period for the master metrics, and daily totals so each 6-hour refresh stays fast as the data grows
- [x] Add and remove master accounts from the admin dashboard (`/admin/masters`), without a restart; `MASTER_EMAILS` only fills an empty list
- [x] A user's profile for the admin dashboard, opened from the usage leaderboard (`GET /admin/users/:userId`, `GET /master/users/:userId`), and the leaderboard's real plan per user
- [x] Debug mode for master accounts and the admin dashboard (`/master/debug`, `/admin/debug`): every request printed on the gateway terminal for 1 to 60 minutes, then off on its own; audited and emailed to every master account
- [ ] Optionally leave the `/health` and `/ready` probes out of debug mode's lines, if container health checks make them too noisy
- [x] Search users by email or name in the admin dashboard, to open a profile without the leaderboard: `GET /admin/users` (admin key only), infinite scroll with a cursor, filters by plan, account type and verified, sort by sign-up date, name or email
- [ ] A trigram index for the user search, if the user count grows large enough for `contains` to be slow
- [ ] Show where a master account came from (`MASTER_EMAILS` or the dashboard) and warn before removing the last one
- [x] Keep master accounts out of the user-facing API: only `GET /master/metrics` stays as a master route, admin API keys are managed on the server with `npm run admin-keys`, and users never see a `master` field or plan unless they are one
- [ ] A support or admin tool to change an account type (today it's changed by hand in the database)
- [x] Terms and Conditions: versions published with an admin API key (audited, every master account emailed), accepted by users within 30 days or before first use for new users, then required on every signed-in route but the workspace and the terms routes
- [ ] Email users when new Terms and Conditions are published, and again before their deadline

## CipSeq

- [x] Separate PostgreSQL database with its own Prisma schema, client and migrations
- [x] Cipherion KMS client (gRPC + TLS), with a KMS check in `/ready`
- [x] Treat `PERMISSION_DENIED` as a wrong passphrase only for the KMS's exact `incorrect passphrase` text, so a refused gateway certificate can't lock a project out
- [ ] Test against the real KMS that a wrong passphrase still answers `403` and is counted (if the KMS's wording changes, wrong guesses would stop counting towards the limit)
- [ ] Optional concurrency limit on KMS calls, if the KMS needs protection from bursts
- [x] Projects and initialisation with the user's passphrase
- [x] Audit events for successful project writes
- [x] Key rotation and key versions (old wrapped keys aren't kept; only the admin rotates)
- [x] Groups and group members (only the project admin creates or deletes a group and is a group admin by default; they can assign acting admins)
- [x] Rotate group keys manually, project admin only, at most once per group in 48 hours (a new group root key and GDEK each time; old wrapped pairs aren't kept)
- [x] `GET /workspace`: one read for everything the signed-in user is a part of
- [x] In-app invitations (send, accept and decline; an acting admin's invitations need the project admin's approval; shown in `/workspace` notifications)
- [x] Project-wide removal by the project admin only; acting admins remove members and devices from their own group
- [x] Require verified emails before production (email sign-in now needs a verified address)
- [ ] Activity emails, in their own branch: first invitations (the only way someone without an account learns of one), certificate issued and envelope job stopped; then members and devices approved, rejected, revoked or removed, role changes, deleted projects and groups, and new sign-ins; with a setting for which emails each person gets
- [ ] Expire invitations that stay open
- [x] Add device requests to `/workspace` notifications
- [x] Device registration and approval, with envelopes created by a background job that holds the passphrase in memory only
- [x] Device and member revocation (soft delete all versions of the envelopes, with no rotation)
- [x] Ask the project admin to rotate after every revocation of a device that had the group's key (member removed or left, device revoked or deleted): `KEY_ROTATION_RECOMMENDED` with `rotationReason`, until the key is rotated past the device's version or dismissed
- [ ] Live notifications for the dashboard (server-sent events), then Web Push for installed web apps, including iPhone
- [x] Show envelope jobs as in progress, stopped or completed, and resume a stopped one with the passphrase
- [x] Certificate branch: port 3443, device certificates, enrol and renew, `POST /cipseq/crypto/encrypt` and `/decrypt`, Better Auth bearer plugin and fixed 1-day sessions. This is what delivers envelopes to devices, and proves a device is genuine
- [x] TLS pin tooling (now `make pin-setup` and `make local-gateway` in the KMS repository) and docs for generating, delivering and rotating pins
- [x] Revoke a device's certificates with the device
- [x] Dockerfile for Coolify, with certificates mounted at `/certs` instead of baked into the image
- [ ] Run the built image on Coolify with the engine port published, and check the live pin ([docs/tls-pins.md](docs/tls-pins.md))
- [x] UUID v4 ids for users, sessions and accounts, and `npm run users:migrate-ids` for existing ones
- [ ] Complete the encrypt and decrypt response to the agreed 11-field contract (only `requestId`, `status` and `envelope` today). Blocks shipping these routes to an engine
- [ ] Send the certificate-issued notice by email, through a retrying outbox worker on `deviceCertificateNotice`. Blocks production, because a stolen session can enrol a certificate
- [ ] Derive device ids from the device's key and check them at registration (today only the format is checked, so an id can be squatted)
- [ ] Decide on F-01 from the KMS audit: wrapped keys aren't bound to their project or group
- [ ] Deploy port 3443 directly, not through Traefik, prove the served pin on staging, and add a firewall connection limit
- [x] Metrics: an `envelopeDelivery` row per delivery (encrypt or decrypt, linked to its audit row), a leaderboard of the top 10 projects, users and devices in the admin's projects, and usage for a project, group, user or device, as UTC time series (`GET /api/v1/cipseq/metrics/leaderboard` and `/usage`)
- [ ] Daily totals for the metrics once raw counts get slow (100,000 deliveries took about 100 ms for the leaderboard's `all`, and the cost grows with the rows in the period)
- [x] Engine usage report (operation audit): the engine's own `requestId` and what it protects are sent with each envelope fetch, the result is reported to `POST /cipseq/crypto/operations/:requestId/result` and updates that `envelopeDelivery` row, the engine version header is stored, and admins get an item history by `itemHash`. `errorReason` and `fileNameHash` were dropped instead of capped and salted
- [ ] Metrics by outcome, data kind and size from the operation audit columns, and a count of operations whose result never arrived (`UNKNOWN`)
- [ ] Retention for `envelopeDelivery` rows and their engine-reported values (`itemHash`, sizes, media types are personal data), and decide how long item history goes back
- [ ] Measure the result writes under load (one update per operation); if they're too heavy, batch them or partition `envelopeDelivery` by month
- [ ] Record the gateway's own handling time per fetch (`gatewayMs`), so `durationMs` can be split into the gateway's part and the network-plus-device part
- [ ] Engine fields left out of the operation audit for now: `source` (extension, desktop app) and `platform`
- [ ] Update `GATEWAY_OPERATION_AUDIT.md` for UUID `requestId`s (it still describes `req_…`), or move it to `docs/`
- [ ] Remaining `pending.md` items: more audit fields and audit refusals (A1, A2), last delivery per device (A3), an audit read API (A4), and the engine-side items (A5–A7)
- [ ] Load test envelope delivery (a device lock and an audit row per request), and decide whether to keep the lock and how long to keep `device.envelope_delivered` rows
- [ ] Test certificates from the old and new device CAs, a real expired `KMS_CLIENT_CERT`, and a KMS outage on the certificate routes
- [ ] Agree with the team: the updated KMS proto with `IssueDeviceCertificate` (applied here; compare with the KMS's file), `/api/v1/cipseq` paths, the 1-day session, `503` with `Retry-After` while a device's new envelope isn't ready (a 10,000-device job takes about 5 minutes), the `403` `PLAN_LIMIT_REACHED` refusal with `resetsAt` on encrypt and decrypt, and who generates and protects pins B and C
- [ ] Ask the KMS team why `CreateDeviceEnvelope` slows from about 90 ms to 120–146 ms after a few minutes of sustained load, and how many calls at once it can take (a 10,000-device job took 314 s at 5 at a time; the KMS alone stayed at about 50% CPU)
- [ ] Decide whether to allow one early rotation after a revocation (a modified engine can keep a revoked envelope until the next rotation, and the 48-hour limit can extend that)
- [ ] Limit repeat `request-approval` calls after a refusal
- [ ] Alert the project admin by email or push when an envelope job stops (today they see it only on their next `/workspace` load)
- [ ] Let a running envelope job finish before shutdown (a deploy interrupts it, and the admin has to resume it)
- [ ] Retention for old envelope versions (they're kept indefinitely: about 26 MB and 2,000 audit rows per rotation of a 10,000-device group)
- [ ] Make `envelopeCount` on `ENVELOPES_COMPLETED` exact (it's the number missing when the job or its last resume started)
- [ ] Test a KMS that stops during a job against the real KMS (only unit tested)
- [x] Per-project limit on passphrase attempts in Redis (the KMS is stateless and can't count them)
- [x] Make the full e2e suite reliable in parallel: longer e2e limits, a unique stamp per test file, and load-tolerant timing checks
- [ ] Test rotation against a KMS that accepts the connection and never answers (a closed port is tested; the deadline and its `503` mapping are only unit tested)
- [x] Rate-limit project, group, invitation and device routes: 60 writes a minute per user on every CipSeq and Dashboard write, and 600 requests a minute per IP on all non-auth routes
- [ ] Tighter per-route buckets if needed (for example invitations or device registrations per hour); `@RateLimit()` takes a bucket name for this
- [ ] Paginate the project list
- [ ] Revisit `/workspace` for very large accounts (return `memberCount` and load members per group; a 10,000-member group with one device each took 262–558 ms locally and returned 2.8 MB)
- [ ] Audit reads and failed attempts
- [x] Archive and un-archive projects and groups (what soft delete was), and permanent delete with `confirmName`, which destroys the keys and keeps the row, with its name, for the operation records and audit trail
- [x] Delete a device (its owner): revoked everywhere, hidden, row and revoked certificates kept
- [x] Archived projects and groups in `GET /workspace`, for the project admin
- [x] Leave a group (member or acting admin)
- [x] Device operating system on registration, returned on the device and in the workspace
- [x] Keep the engine port's registration answer to the four fields installed engines accept (no `os`)
- [ ] Engine team: send `os` at registration, and ignore unknown fields in the gateway's answers
- [x] Profile image link on update-user, returned in the profile and workspace
- [x] Device approval and revoke times (`approvedAt`, `revokedAt`) in the workspace
- [ ] Decide whether the gateway should host profile images itself, so viewing a member's picture doesn't reveal the viewer's IP to a third-party host
- [ ] Engine team: confirm the gateway can compute `itemHash` from a `CIP:` token, and make the encrypt result report mandatory, so a token can be traced to its operation
- [ ] Statistics from the operation records (by data kind, size, outcome, MIME type, device, member and group), once the views are agreed
- [x] Platform statistics for management: `/admin/metrics` with admin API keys (created, listed and revoked by master accounts with their password), custom date ranges, and API and engine calls, success rates, errors, latency and data by OS, a leaderboard, top endpoints, and active and inactive users and projects
- [x] Admin dashboard statistics and admin changes to plans and limits (with billing tiers): `/admin/metrics` and `/admin/billing/plans…`, the free plan included (#49, #53, #56)
- [ ] Project admin handover and a plan for lost passphrases (one admin per project, no recovery today)
- [ ] Confirm with the KMS: where the master key lives and how it is backed up and rotated (the proto has no RPC to re-wrap root keys), and whether wrapped keys are bound to their project id
- [x] Record refused access attempts and alert the admins (government proposal): a device asking for a group it isn't approved for, and a revoked, deleted or lost device used again; a notification and an email, a refusal list per group, and refusals in item history
- [x] Device delete: "lost or stolen" (alerts the former groups' admins at once and recommends a key rotation where the device had the key) and "sign out everywhere"

## Deferred

- [ ] Cipherion EnQrypt
- [ ] Zentriq

## Operations

- [x] Health and readiness endpoints (PostgreSQL and Redis)
- [x] Database startup check and connection-loss logging for both databases
- [x] Keep the gateway's logs on after startup: the docs-only engine app no longer silences Nest's shared logger (debug mode, connection events and job errors printed nothing on local and dev)
- [ ] Require SSL (`sslmode=require` or stricter) on `DATABASE_URL` and `CIPSEQ_DATABASE_URL` in production, like `rediss://` for Redis
- [ ] Return `503` instead of `500` from Dashboard routes while a database is unreachable
- [ ] Backups and point-in-time recovery for the CipSeq database, with a tested restore (it holds the only copy of the wrapped keys)
- [x] Refuse to start unless both databases, Redis and the KMS can all be reached, with an exit code per dependency (10–13)
- [x] Start without the SMTP server, wait up to 45 seconds for a slow one, and try a failed email once more
- [x] Show what is wrong with SMTP in `GET /ready` (`smtp`), without making the instance unready
- [ ] Find out why the SMTP provider sometimes takes 25 to 30 seconds to log in, or change provider
- [x] Environment template for Coolify (`env.coolify`): every mandatory and optional variable, described
- [x] One log line when any dependency's connection is lost and one when it's back (SMTP watched too), recorded in a `systemEvent` table apart from the user audit trail
- [ ] Retention for `systemEvent` rows, and a read API or dashboard for them
- [ ] Alert someone (email or a monitoring hook) when a dependency stays down, rather than only logging it
- [ ] Compress responses before production (`/workspace` was 2.26 MB for 10,000 members and devices, 102 KB gzipped)
- [ ] Decide whether the public `/ready` response should name its dependencies (`database`, `cipseq`, `redis`, `kms`, `smtp`)
- [x] OpenAPI / Swagger documentation (`/api/v1/docs`, not served in production)
- [x] Engine listener routes and desktop sign-in in the Swagger docs, with every optional field; auth routes that can't work here left out
- [ ] Drop the accepted `glob`/`minimatch` advisories (GHSA-3g3m-2fjr-6pw4, GHSA-g3hv-75wg-m249) once `@fastify/static` moves to glob 14; they only affect a startup glob over Swagger UI's own files
- [x] Container entrypoint that applies both databases' migrations on every start, then starts the gateway (exit 20/21 if migrations fail)
- [ ] Confirm on Coolify that a deploy reaches `healthy` with the `/api/v1/health` check (not tested locally: the local KMS isn't reachable from a container)
- [ ] CI pipeline (lint, test, build, and building the Docker image)
- [x] Postman load test (`postman/performance/`): setup collection (sign in, lift and restore the rate limits) and a read-heavy load collection
- [ ] Database pool settings (`DATABASE_POOL_MAX`, `CIPSEQ_DATABASE_POOL_MAX`, the wait for a connection): a local load test at 2,000 virtual users filled node-postgres's default 10 connections, and requests failed with `timeout exceeded when trying to connect`
- [ ] Answer a full database pool with `503` on every route (today most routes answer `500` with a stack trace in the log), and log the short reason instead of only `Error`
- [ ] Don't report a database as lost while its pool is only busy: the heartbeat waits in the same queue as requests and timed out under load, logging and recording a false outage
- [ ] Run a load test on staging from another machine or Postman's cloud runner, once staging exists
