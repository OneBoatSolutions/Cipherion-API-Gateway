# API changes for the admin dashboard

These are the gateway's routes for the admin dashboard, merged into `dev` up to PR #61. In #61, admin API keys are managed only on the server, and the master versions of profiles and debug mode are gone. The only master route left is `GET /master/metrics`. Master accounts, the free plan as a tier and user profiles (sections 4, 8 and 9) came in #56; debug mode (section 10) in #57, with its printed lines working from #60; the user list (section 11) in #59. The customer-facing changes for the CipSeq frontend are in [api-changes-for-frontend.md](api-changes-for-frontend.md).

- **Base path:** `/api/v1`
- **Swagger:** every route is in the console port's `/docs`, under the `master` and `admin` tags, with its full schema.
- **Amounts:** always in paise (integer). `99900` is ₹999.00. Prices include GST.

## Summary

| #   | Change                                 | Routes                                                                                         | Credential                                  | PR                                       |
| --- | -------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------- | ---------------------------------------- |
| 1   | Platform statistics                    | `GET /master/metrics`, `GET /admin/metrics`                                                    | Master session, or admin key                | #44, #49                                 |
| 2   | Admin API keys                         | No routes: `npm run admin-keys` on the server                                                  | Server access                               | #49, changed in #61                      |
| 3   | Terms and Conditions                   | `POST /admin/terms`, `GET /admin/terms`, `GET /admin/terms/:termsVersionId`                    | Admin key                                   | #52                                      |
| 4   | Tiers and prices                       | `/admin/billing/plans…`, `/admin/billing/prices/:priceId`                                      | Admin key                                   | #53, #54                                 |
| 4   | The free plan as a tier                | `/admin/billing/plans…` (the `free` tier)                                                      | Admin key                                   | #56                                      |
| 5   | Company plans                          | `/admin/billing/company-subscriptions…`                                                        | Admin key                                   | #54                                      |
| 6   | Billing support: lookups, re-sync      | `GET /admin/billing/customers`, `POST …/customers/:userId/resync`, `GET …/payments/:paymentId` | Admin key                                   | #55                                      |
| 7   | Alerts and refunds                     | `/admin/billing/alerts…`, `/admin/billing/refunds`                                             | Admin key (refunds: plus a master password) | #55                                      |
| 8   | Master accounts                        | `GET /admin/masters`, `POST /admin/masters`, `DELETE /admin/masters/:email`                    | Admin key                                   | #56                                      |
| 9   | User profiles                          | `GET /admin/users/:userId`                                                                     | Admin key                                   | #56; `/master/users` removed in #61      |
| 10  | Debug mode                             | `GET`/`PUT /admin/debug`                                                                       | Admin key                                   | #57, #60; `/master/debug` removed in #61 |
| 11  | User list                              | `GET /admin/users`                                                                             | Admin key                                   | #59                                      |
| 12  | Lifting the rate limits (staging only) | `GET`/`PUT /admin/rate-limits`                                                                 | Admin key                                   | Not merged yet                           |

## Credentials

There are two kinds, and each route takes exactly one:

- **Admin API key:** the header `Authorization: Bearer <key>`. Keys start with `cip_admin_`, are created on the server (section 2), and work only on `/admin/*` routes. Every route in this document but one takes it.
- **Master session:** only for `GET /master/metrics`, the same figures as `GET /admin/metrics`: the session cookie of a master account (section 8; its email must be verified). It answers `404` to anyone else. A missing, wrong or revoked key answers `404`, so the routes aren't revealed. Each key can make 30 requests a minute (`429` with `Retry-After` past that). `503` means the gateway couldn't check the key (a store is down).

Everything an admin key changes is audited under the master account that created the key, and emailed to every master account.

### Error bodies

```json
{
  "statusCode": 409,
  "message": "A plan with code pro already exists",
  "error": "Conflict"
}
```

Billing errors also carry a `code`, and some carry extra fields:

```json
{
  "statusCode": 409,
  "error": "Conflict",
  "code": "REFUND_EXCEEDS_PAYMENT",
  "message": "At most ₹499.00 of this payment can still be refunded",
  "remainingMinor": 49900
}
```

Errors shared by the billing routes:

| Status | `code`                   | Meaning                      |
| ------ | ------------------------ | ---------------------------- |
| `502`  | `BILLING_PROVIDER_ERROR` | Razorpay refused the request |
| `503`  | `BILLING_UNAVAILABLE`    | Razorpay isn't configured    |
| `503`  | `BILLING_PROVIDER_ERROR` | Razorpay couldn't be reached |

---

## 1. Platform statistics

`GET /master/metrics` (master session) and `GET /admin/metrics` (admin key) return the same response.

### 1.1 Fixed periods

With no query, the answer is the stored snapshot, refreshed at 00:00, 06:00, 12:00 and 18:00 UTC. `generatedAt` is when it was taken.

It has four periods, `today`, `week`, `month` and `year`. Each has `totals` and `series` (buckets in UTC, every bucket present), plus:

| Field                                        | What it is                                                                                                                                                                                                                                                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `totals.projectsArchived`, `groupsArchived`  | Archives in the period. `projectsDeleted` and `groupsDeleted` count permanent deletes only                                                                                                                                                                                                             |
| `apiCalls`                                   | Requests, with `byArea` (`cipseq`, `dashboard`, `auth`, `master`, `other`). `unmatched` is requests for no route                                                                                                                                                                                       |
| `engineCalls`                                | Engine listener requests, with `byCall` (`register`, `enrol`, `renew`, `encrypt`, `decrypt`, `result`, `other`)                                                                                                                                                                                        |
| `successRate.encrypt`, `successRate.decrypt` | `rate` from 0 to 1, or `null` when there were no results, with `succeeded`, `failed` and `unknown`                                                                                                                                                                                                     |
| `errors.engine.items`                        | Operation, code, count. `distinct` is the number of rows                                                                                                                                                                                                                                               |
| `errors.gateway.items`                       | Port (`MAIN` or `ENGINE`), method, route, status, count                                                                                                                                                                                                                                                |
| `latencyByOs`                                | Per OS, encrypt and decrypt: `avgMs` (`null` without data)                                                                                                                                                                                                                                             |
| `bytesByOs`                                  | Per OS, encrypt and decrypt: `bytes`                                                                                                                                                                                                                                                                   |
| `leaderboard`                                | Per user: `userId`, name, email, plan, operations, success rate, bytes encrypted and decrypted, average times, projects, last operation. `plan` is upper-case: `MASTER`, `FREE` or a paid tier's code such as `PRO` (before, always `FREE` or `MASTER`). `userId` opens the user's profile (section 9) |
| `topEndpoints`                               | Method, route, count, average ms                                                                                                                                                                                                                                                                       |
| `users`, `projects`                          | Active, inactive and never used                                                                                                                                                                                                                                                                        |

API and engine call counts start on the day #49 was deployed, so older periods show `0` for them.

### 1.2 Custom range

`?from=2026-01-01T00:00:00Z&to=2026-02-01T00:00:00Z` answers `{ generatedAt, range }`, where `range` has the same fields as one period. It's computed live, so it can take a few seconds.

- **Range:** at most 366 days, and `to` not in the future; otherwise `400` with a message.
- **Buckets** in `range.series`: hours up to 2 days, days up to 92 days, then months.
- **Limits:** 5 ranges a minute (`429`); `503` if it takes over 30 seconds.

---

## 2. Admin API keys (server only)

There are no web routes for keys: the admin dashboard can't create, list or revoke them, and neither can a master session, so a leaked key or session can never make another. Whoever runs the gateway does it on the server or in its container:

```bash
npm run admin-keys -- create --name "Admin dashboard" --as <master email>
npm run admin-keys -- list
npm run admin-keys -- revoke <keyId> --as <master email>
```

- **`--as`:** the master account the change is made for (a master with a verified email). It's audited under that account, and every master account is emailed.
- **The key** is printed once, by `create`. The gateway stores only its SHA-256 and can't show it again. Afterwards a key is recognised by its name and first 16 characters (`list`).
- **At most 10 keys** are active at once.
- **Revoking** stops the key on its next request. The dashboard then gets `404` on every route until it's given a new key.

Give the key to the admin dashboard's server through its secret configuration, never in browser code.

---

## 3. Terms and Conditions (admin key)

### `POST /admin/terms`: publish a version

| Field     | Type   | Rules                                                                                                               |
| --------- | ------ | ------------------------------------------------------------------------------------------------------------------- |
| `version` | string | The label users see, such as `2026-12`. 1 to 32 letters, digits or `. _ -`, starting with a letter or digit. Unique |
| `content` | string | The full text in Markdown, stored exactly as sent. 1 to 200,000 characters                                          |

Answers `201` with the version (fields below, with `content`). `400` for an invalid field, `409` if that `version` exists.

What publishing does:

- The version is current at once.
- Existing users have a set number of days to accept it, with a notification in their workspace. After that, every route except sign-in, the workspace and accepting answers `403 TERMS_NOT_ACCEPTED`.
- New users must accept it before using anything else.
- A version can't be edited or removed. To correct one, publish another.

### `GET /admin/terms` and `GET /admin/terms/:termsVersionId`

The list is every version, newest first (the first is current), without `content`. The single version includes `content`.

| Field              | Type    | Meaning                          |
| ------------------ | ------- | -------------------------------- |
| `id`               | uuid    |                                  |
| `version`          | string  | The label                        |
| `contentSha256`    | string  | Hex SHA-256 of `content` (UTF-8) |
| `publishedAt`      | date    |                                  |
| `publishedByKeyId` | uuid    | The admin key that published it  |
| `acceptedCount`    | integer | Users who accepted it            |
| `content`          | string  | Single version only. Markdown    |

---

## 4. Tiers and prices (admin key)

A tier (`plan`) holds limits; its prices are separate rows.

**The free plan is a tier too**, with `code: free`. It applies to everyone without a live subscription (and isn't a master). It's listed by `GET /admin/billing/plans` and changed with `PATCH /admin/billing/plans/:planId` like any tier: name, description, the six limits and `sortOrder`. A new limit applies to every free user within 30 seconds. Two things differ, because it's never sold:

- `active: false` on it answers `409` with `code: FREE_PLAN_FIXED`;
- adding a price to it answers `409` with `code: FREE_PLAN_FIXED`.

Its `prices` is always empty and `activeSubscribers` always `0`. Its `accountType` is `INDIVIDUAL`, but it applies to company accounts too. `free` can't be used as a new tier's `code`.

### `POST /admin/billing/plans`: create a tier

| Field                    | Type            | Rules                                                                                                                      |
| ------------------------ | --------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `code`                   | string          | Unique, never changes. 2 to 32 lower-case letters, digits or `-`, starting with a letter. `free` and `master` are reserved |
| `name`                   | string          | 1 to 50 characters                                                                                                         |
| `description`            | string or null  | Optional, up to 500 characters                                                                                             |
| `maxProjects`            | integer or null | **Required.** Projects the user is admin of. `null` is unlimited                                                           |
| `maxGroupsPerProject`    | integer or null | **Required.** Groups per project                                                                                           |
| `maxPeoplePerGroup`      | integer or null | **Required.** Members besides the project admin, plus open invitations                                                     |
| `maxDevices`             | integer or null | **Required.** Active devices                                                                                               |
| `maxEncryptionsPerMonth` | integer or null | **Required.** Per calendar month (UTC)                                                                                     |
| `maxDecryptionsPerMonth` | integer or null | **Required.** Per calendar month (UTC)                                                                                     |
| `sortOrder`              | integer         | Optional, 0 to 1000, default 0. Lower is listed first                                                                      |
| `accountType`            | enum            | Optional. `INDIVIDUAL` (default): one seat, paid by autopay. `COMPANY`: priced per seat, paid by invoice. Never changes    |

Limits are integers from 0 to 1,000,000,000. Every limit must be sent, so a forgotten field never means unlimited by accident.

Answers `201` with the tier. `409` if the `code` exists. A tier is offered only once it has a price.

### `GET /admin/billing/plans`

Every tier, active or not, with every price and its subscriber count.

**Tier fields:** `id`, `code`, `name`, `description`, `accountType`, `limits`, `active`, `sortOrder`, `createdAt`, `updatedAt`, `prices`, `activeSubscribers` (active or retrying a renewal).

**`limits`:** `projects`, `groupsPerProject`, `peoplePerGroup`, `devices`, `encryptionsPerMonth`, `decryptionsPerMonth`; `null` is unlimited. (The request fields have a `max` prefix; the response fields don't.)

**Price fields:**

| Field            | Meaning                                                                 |
| ---------------- | ----------------------------------------------------------------------- |
| `id`             |                                                                         |
| `period`         | `MONTHLY` or `YEARLY`                                                   |
| `currency`       | `INR`                                                                   |
| `amountMinor`    | In paise, GST included. Per seat for a company tier                     |
| `collection`     | `AUTOPAY` (individual) or `INVOICE` (company)                           |
| `active`         | `false`: no longer offered to new subscribers                           |
| `providerPlanId` | Razorpay's plan, for `AUTOPAY` prices only                              |
| `forUserId`      | A negotiated price: the only account it's offered to. `null` for public |
| `createdAt`      |                                                                         |

### `PATCH /admin/billing/plans/:planId`: change a tier

Only the fields sent change: `name`, `description`, any of the six limits, `active` and `sortOrder`. `code`, `accountType` and prices can't change here.

- **A new limit** applies to every subscriber within 30 seconds. Data already over it is kept; only new items are refused.
- **`active: false`** stops offering the tier. Existing subscribers keep it. Refused for the free plan (`409 FREE_PLAN_FIXED`).

Answers `200` with the tier.

### `POST /admin/billing/plans/:planId/prices`: add a price

| Field         | Type    | Rules                                                                                                    |
| ------------- | ------- | -------------------------------------------------------------------------------------------------------- |
| `period`      | enum    | `MONTHLY` or `YEARLY`                                                                                    |
| `amountMinor` | integer | In paise, GST included. 100 (₹1) to 1,000,000,000 (₹1 crore)                                             |
| `forEmail`    | email   | Optional, company tiers only. A negotiated price, offered only to that account and never listed publicly |

- **An individual tier's price** creates a plan on Razorpay first, so it can answer `502` or `503`.
- **A company tier's price** creates nothing on Razorpay.

Answers `201` with the tier. A price is never edited: to change one, add the new price and deactivate the old one. Subscribers stay on the price they chose.

### `DELETE /admin/billing/prices/:priceId`: stop offering a price

New subscribers can't choose it any more; existing subscriptions keep it. Answers `200` with the tier, also if it was already inactive.

---

## 5. Company plans (admin key)

### `POST /admin/billing/company-subscriptions`: set up a company

| Field              | Type    | Rules                                                                                                                                                                              |
| ------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `email`            | email   | The company account. It must be a `COMPANY` account with a phone number and billing details                                                                                        |
| `priceId`          | uuid    | A company tier's price, public or negotiated for this account                                                                                                                      |
| `seats`            | integer | 1 to 100,000, and at least the seats already in use                                                                                                                                |
| `paymentTermsDays` | integer | Optional, 0 to 365. `0` (default): paid in advance, and the plan starts once the first invoice is paid. `N`: the plan starts now, and each invoice is due N days after it's issued |

Issues the first invoice, which Razorpay emails to the company. An unpaid checkout the company started itself is replaced.

**`409` codes:**

| `code`                     | When                                                   |
| -------------------------- | ------------------------------------------------------ |
| `ACCOUNT_TYPE_MISMATCH`    | Not a company account                                  |
| `PHONE_REQUIRED`           | No phone number on the profile                         |
| `BILLING_DETAILS_REQUIRED` | No billing details                                     |
| `SEATS_IN_USE`             | Fewer seats than are in use                            |
| `SUBSCRIPTION_EXISTS`      | It already has a plan, or an earlier checkout was paid |
| `MASTER_ACCOUNT`           | A master account (no limits)                           |

### `GET /admin/billing/company-subscriptions`

Live company plans, newest first, up to 500:

| Field                                    | Meaning                                           |
| ---------------------------------------- | ------------------------------------------------- |
| `id`, `userId`, `email`, `companyName`   |                                                   |
| `status`                                 | See "Subscription statuses" below                 |
| `planCode`, `period`                     |                                                   |
| `pricePerSeatMinor`, `currency`          |                                                   |
| `seats`                                  | Paid for now                                      |
| `nextSeats`                              | Fewer seats from the next period, or `null`       |
| `seatsUsed`                              | People in the company's live groups, counted once |
| `paymentTermsDays`                       |                                                   |
| `currentPeriodStart`, `currentPeriodEnd` |                                                   |
| `cancelAtPeriodEnd`                      |                                                   |
| `unpaidInvoices`                         | Issued and not paid (invoice fields in section 6) |

### `PATCH /admin/billing/company-subscriptions/:subscriptionId`

Only the fields sent change.

- **`seats`** (1 to 100,000): more seats issue a prorated invoice for the rest of the period (added at once with payment terms, otherwise once paid). Fewer seats apply from the next period, never below those in use.
- **`paymentTermsDays`** (0 to 365): applies to invoices issued from now on, including one for a seat change in the same request.

Answers `200` with the plan. `409` with `SEAT_CHANGE_UNSUPPORTED` or `SEATS_IN_USE`.

---

## 6. Billing support: lookups and re-sync (admin key)

### `GET /admin/billing/customers?email=` or `?userId=`

One customer's billing. Send one of the two (`400` with neither).

| Field                        | Meaning                                                                                               |
| ---------------------------- | ----------------------------------------------------------------------------------------------------- |
| `userId`, `email`, `name`    |                                                                                                       |
| `accountType`, `companyName` | `INDIVIDUAL`, `COMPANY` or `null`                                                                     |
| `subscriptions`              | Newest first, up to 20                                                                                |
| `invoices`                   | Newest first, up to 100                                                                               |
| `refunds`                    | Section 7                                                                                             |
| `alerts`                     | Section 7, resolved ones too                                                                          |
| `disputes`                   | Below                                                                                                 |
| `paymentEvents`              | What Razorpay told the gateway about this customer (failed payments included), newest first, up to 50 |

**Subscription:** `id`, `status`, `collection` (`AUTOPAY` or `INVOICE`), `planCode`, `providerSubscriptionId`, `seats`, `currentPeriodStart`, `currentPeriodEnd`, `cancelAtPeriodEnd`, `endedAt`, `createdAt`.

**Invoice:**

| Field                                                       | Meaning                                                                                                                 |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `id`, `subscriptionId`                                      |                                                                                                                         |
| `kind`                                                      | `SUBSCRIPTION_CHARGE` (an autopay charge), `PERIOD` (a company period) or `SEATS` (seats added during a period)         |
| `amountMinor`, `taxMinor`, `currency`                       | Paid, or due while `issued`. `taxMinor` is the GST in it                                                                |
| `status`                                                    | `paid`, `issued` (to pay), `expired`, `cancelled`, or `paid_late` (paid after the gateway cancelled it; needs a refund) |
| `seats`                                                     | `PERIOD`: seats it pays for. `SEATS`: the seat count once paid                                                          |
| `periodStart`, `periodEnd`, `dueAt`, `paidAt`               |                                                                                                                         |
| `invoiceUrl`                                                | Razorpay's hosted invoice                                                                                               |
| `refundedMinor`                                             | Refunded or on its way back. `0` when none                                                                              |
| `providerInvoiceId`, `providerOrderId`, `providerPaymentId` | Razorpay's ids                                                                                                          |
| `createdAt`                                                 |                                                                                                                         |

**Dispute:** `providerDisputeId`, `providerPaymentId`, `invoiceId`, `amountMinor`, `currency`, `status` (`open`, `under_review`, `won`, `lost` or `closed`), `reasonCode`, `respondBy`, `createdAt`, `updatedAt`.

**Payment event:** `type` (such as `invoice.paid` or `payment.failed`), `providerPaymentId`, `providerSubscriptionId`, `receivedAt`.

### `POST /admin/billing/customers/:userId/resync`

Asks Razorpay about the customer's open invoices and autopay subscriptions, and applies anything a lost webhook should have told the gateway. It never cancels or refunds anything. The gateway does the same for everyone every hour; this is for one customer, now.

Answers `200`:

| Field      | Meaning                                              |
| ---------- | ---------------------------------------------------- |
| `checked`  | Invoices and subscriptions asked about               |
| `changed`  | How many were behind Razorpay and are now up to date |
| `failed`   | How many Razorpay couldn't answer about              |
| `customer` | The customer's billing afterwards (as above)         |

### `GET /admin/billing/payments/:paymentId`

Looks a Razorpay payment up live: was this customer charged? `paymentId` is a Razorpay payment id, `pay_` followed by 6 to 32 letters or digits.

| Field                           | Meaning                                                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `payment`                       | Read from Razorpay now (below)                                                                                           |
| `ours`                          | Whether it paid something Cipherion issued                                                                               |
| `userId`                        | The customer, when it's ours                                                                                             |
| `invoice`                       | The invoice it paid, as stored, or `null`                                                                                |
| `refunds`, `disputes`, `alerts` | For this payment                                                                                                         |
| `summary`                       | A sentence on its state, such as "Captured and applied" or "Failed: the bank reverses any debit within 5–7 working days" |

**`payment`:** `providerPaymentId`, `status`, `captured`, `amountMinor`, `refundedMinor`, `currency`, `method` (such as `upi` or `card`), `providerOrderId`, `providerInvoiceId`, `createdAt`. Card, UPI and contact details are never returned.

**`payment.status`:**

| Status       | Meaning                                                     |
| ------------ | ----------------------------------------------------------- |
| `created`    | Not paid yet                                                |
| `authorized` | Not captured. Razorpay returns it to the customer by itself |
| `captured`   | Money taken                                                 |
| `refunded`   | Refunded in full                                            |
| `failed`     | Not taken. The bank reverses any debit by itself            |

`502` if Razorpay refuses, such as for an unknown payment id.

---

## 7. Alerts and refunds (admin key)

### Alerts

An alert is a payment a person needs to look at. Each one is raised once and emailed to every master account when it's raised.

| `kind`             | `detail`                                                        | Meaning                                                                              |
| ------------------ | --------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `UNSERVED_PAYMENT` | `paid_after_end`, `paid_after_cancel`, `charged_then_cancelled` | Money was taken but nothing was given for it                                         |
| `REFUND_FAILED`    | `refund_failed`                                                 | Razorpay couldn't complete a refund                                                  |
| `DISPUTE`          | `dispute_<status>`                                              | A chargeback. It's answered on Razorpay's dashboard; refunding it as well is refused |

### `GET /admin/billing/alerts?status=open|all`

`open` (the default) lists those not resolved yet; `all` lists every alert. Newest first, up to 200.

| Field                                              | Meaning                                                               |
| -------------------------------------------------- | --------------------------------------------------------------------- |
| `id`, `kind`, `detail`                             |                                                                       |
| `userId`, `subscriptionId`, `invoiceId`            | What it concerns, when known                                          |
| `providerPaymentId`                                | The Razorpay payment                                                  |
| `subjectId`                                        | What makes it unique: the payment, subscription, refund or dispute id |
| `amountMinor`, `currency`                          |                                                                       |
| `resolution`                                       | `REFUNDED`, `REACTIVATED`, `DISMISSED`, or `null` while open          |
| `resolutionNote`, `resolvedAt`, `resolvedByUserId` |                                                                       |
| `createdAt`                                        |                                                                       |

### `POST /admin/billing/alerts/:alertId/resolve`

For an alert handled without a refund.

| Field        | Type   | Rules                                                                                      |
| ------------ | ------ | ------------------------------------------------------------------------------------------ |
| `resolution` | enum   | `REACTIVATED`: the customer got what they paid for another way. `DISMISSED`: nothing to do |
| `note`       | string | Optional, 1 to 500 characters, internal                                                    |

`REFUNDED` can't be sent: it's set only by a refund that names the alert. Answers `200` with the alert, also if it was already resolved.

### `POST /admin/billing/refunds`: refund a payment

Needs a master account's email and password in the body as well as the admin key, so a key alone can't refund.

| Field           | Type    | Rules                                                                                 |
| --------------- | ------- | ------------------------------------------------------------------------------------- |
| `paymentId`     | string  | A Razorpay payment id (`pay_…`)                                                       |
| `amountMinor`   | integer | Optional, in paise, at least 100 (₹1). Left out: everything not refunded yet          |
| `reason`        | enum    | `DUPLICATE`, `PAID_AFTER_END`, `NOT_ACTIVATED`, `WRONG_AMOUNT`, `GOODWILL` or `OTHER` |
| `note`          | string  | Optional, 1 to 500 characters, internal, never shown to the customer                  |
| `alertId`       | uuid    | Optional. The alert this answers; it's resolved as `REFUNDED`                         |
| `approverEmail` | email   | A master account, which approves the refund                                           |
| `password`      | string  | That master account's password. Never stored or logged                                |

- **Where the money goes:** back to the card, UPI or bank account that paid, in 5–7 working days. It can't be sent anywhere else.
- **A refund never changes a plan.**
- **Emails:** the customer and every master account are emailed once Razorpay confirms it.

Answers `201` with the refund. Errors:

| Status | `code` / reason          | Meaning                                                                                                                                               |
| ------ | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `403`  |                          | Wrong password, or the approver isn't a master account (the same answer for both)                                                                     |
| `409`  | `PAYMENT_NOT_CAPTURED`   | Never captured: the bank or Razorpay returns it by itself                                                                                             |
| `409`  | `PAYMENT_DISPUTED`       | Under dispute                                                                                                                                         |
| `409`  | `REFUND_EXCEEDS_PAYMENT` | More than is left; `remainingMinor` says how much is                                                                                                  |
| `429`  |                          | Too many wrong passwords for that master account                                                                                                      |
| `502`  | `BILLING_PROVIDER_ERROR` | Razorpay refused it                                                                                                                                   |
| `503`  | `REFUND_UNCONFIRMED`     | No answer from Razorpay. The body has the `refundId`. Don't refund again: Razorpay's webhook settles it, and it shows in `GET /admin/billing/refunds` |

### `GET /admin/billing/refunds`

Every refund, made through the gateway or on Razorpay's dashboard. Newest first, up to 200.

| Field                                   | Meaning                                                                           |
| --------------------------------------- | --------------------------------------------------------------------------------- |
| `id`                                    | Also Razorpay's `receipt` for it                                                  |
| `providerRefundId`                      | Razorpay's id (`rfnd_…`), `null` until Razorpay answers                           |
| `providerPaymentId`                     |                                                                                   |
| `invoiceId`, `subscriptionId`, `userId` |                                                                                   |
| `amountMinor`, `currency`               |                                                                                   |
| `status`                                | `requested` (Razorpay's answer not known yet), `pending`, `processed` or `failed` |
| `reason`, `note`                        |                                                                                   |
| `source`                                | `GATEWAY` (this route) or `PROVIDER_DASHBOARD` (made on Razorpay's dashboard)     |
| `requestedByUserId`                     | The master account that approved it                                               |
| `alertId`                               |                                                                                   |
| `createdAt`, `processedAt`              |                                                                                   |

---

## 8. Master accounts (admin key)

A master account has no plan limits, sees the platform statistics (section 1), creates admin API keys (section 2) and approves refunds (section 7). Masters are kept by email, so an address can be added before anyone signs up with it; it counts only once the account exists and its email is verified.

Each change applies at once, is audited under the master account that created the key, and is emailed to every master account (a removed one is told too).

### `GET /admin/masters`

Every master email, oldest first:

| Field           | Meaning                                                                                                               |
| --------------- | --------------------------------------------------------------------------------------------------------------------- |
| `email`         | Lower-case                                                                                                            |
| `accountId`     | The account with that email, or `null` if nobody has signed up with it                                                |
| `name`          | That account's name, or `null`                                                                                        |
| `verified`      | Whether that account's email is verified. Only then is it a master. `false` with no account                           |
| `addedAt`       |                                                                                                                       |
| `addedByUserId` | The master account that created the admin key used; `null` for the first masters, set from the server's configuration |

### `POST /admin/masters`

| Field   | Type  | Rules                                                |
| ------- | ----- | ---------------------------------------------------- |
| `email` | email | Up to 254 characters. Matched without regard to case |

Answers `201` with the master (fields above). `400` if it isn't an email, `409` if it's already a master.

### `DELETE /admin/masters/:email`

The email in the path, URL-encoded. Answers `204`. `404` if it isn't a master. The account stays, with the limits of its plan. Admin keys it created keep working until revoked. The last master account can be removed too.

---

## 9. User profiles

`GET /admin/users/:userId` (admin key only) returns the profile. `userId` is the `userId` in the leaderboard (section 1). `404` for an unknown user.

| Field                                                        | Meaning                                                                                         |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `id`, `name`, `email`, `emailVerified`, `image`, `createdAt` | The account. `createdAt` is when they signed up                                                 |
| `accountType`, `companyName`                                 | `INDIVIDUAL`, `COMPANY` or `null` (not chosen yet)                                              |
| `master`                                                     | Whether they're a master account                                                                |
| `limits`                                                     | Their plan and usage, the same object as `account.limits` in their own `GET /workspace` (below) |
| `billing`                                                    | A summary (below). Full detail: `GET /admin/billing/customers?userId=` (section 6)              |
| `cipseq`                                                     | Their projects, groups and devices (below)                                                      |
| `activity`                                                   | Below                                                                                           |

The phone number, keys, envelopes and passphrases are never in it.

**`limits`:**

| Field                                | Meaning                                                                                                                                        |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `master`                             |                                                                                                                                                |
| `plan`                               | `code` (`free`, `master` or a tier's), `name`, `status` (the subscription's, `null` on the free plan), `currentPeriodEnd`, `cancelAtPeriodEnd` |
| `projects`, `devices`                | `{ max, used }`. `max: null` is unlimited                                                                                                      |
| `groupsPerProject`, `peoplePerGroup` | The maximum, or `null`                                                                                                                         |
| `seats`                              | `{ max, used }` on a company plan, otherwise `null`                                                                                            |
| `encryptions`, `decryptions`         | `{ max, used, resetsAt }` for this calendar month (UTC)                                                                                        |

**`billing`:**

| Field            | Meaning                                                                                                                                                                                         |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subscription`   | The newest subscription that hasn't ended, or `null`: `id`, `status`, `collection`, `planCode`, `planName`, `seats`, `nextSeats`, `currentPeriodStart`, `currentPeriodEnd`, `cancelAtPeriodEnd` |
| `unpaidInvoices` | Issued and not paid (invoice fields in section 6)                                                                                                                                               |
| `openAlerts`     | Billing alerts not resolved yet (section 7)                                                                                                                                                     |

**`cipseq`** (up to 200 of each; deleted ones are left out):

| Field      | Meaning                                                                                                                                 |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `projects` | `id`, `name`, `admin` (`true`: the project admin; `false`: in one of its groups), `archived`. Administered ones first                   |
| `groups`   | `projectId`, `projectName`, `groupId`, `groupName`, `role` (`ADMIN`, `ACTING_ADMIN` or `MEMBER`), `archived` (the group or its project) |
| `devices`  | `id`, `name`, `os`, `status` (`ACTIVE` or `REVOKED`), `createdAt`, `revokedAt`                                                          |

**`activity`:**

| Field                  | Meaning                                                                             |
| ---------------------- | ----------------------------------------------------------------------------------- |
| `lastSignInAt`         | When their newest stored session began, or `null`                                   |
| `lastOperationAt`      | Their last encryption or decryption, or `null`                                      |
| `operationsLast30Days` | Encryptions and decryptions in the last 30 days                                     |
| `termsAccepted`        | `{ version, acceptedAt }`: the newest Terms and Conditions they accepted, or `null` |

---

## 10. Debug mode

While debug mode is on, the gateway prints one line on its terminal for every request on both ports (console and engine), from anyone. It's for following what's being called while investigating a problem. It always turns itself off after the minutes asked for (at most 60), and every gateway instance sees the switch within 5 seconds.

`GET /admin/debug` and `PUT /admin/debug` take an admin key; there's no master version. The change is a `PUT`: a `POST` answers `404 Cannot POST /api/v1/admin/debug`.

Before #60, a local or dev gateway turned debug mode on but printed nothing (its logs were silenced after startup). Update and restart it to see the lines.

### `PUT /admin/debug`

| Field     | Type    | Rules                                                                                          |
| --------- | ------- | ---------------------------------------------------------------------------------------------- |
| `enabled` | boolean | Required                                                                                       |
| `minutes` | integer | 1 to 60, default 15. How long it stays on, counted from now. Ignored when `enabled` is `false` |

- Turning it on while it's on sets a new end time.
- Turning it off while it's off changes nothing and records nothing.
- Turning it on or off is audited as `debug.enabled` or `debug.disabled` (under the master account that created the key) and emailed to every master account. Running out on its own isn't.
- `400` for invalid fields, `503` if the gateway's Redis is unreachable (nothing changed).

### Response (both routes)

| Field              | Meaning                                                              |
| ------------------ | -------------------------------------------------------------------- |
| `enabled`          |                                                                      |
| `until`            | When it turns itself off, or `null` while off                        |
| `enabledByUserId`  | The master account that created the admin key used; `null` while off |
| `enabledWithKeyId` | The admin key used, if one was; otherwise `null`                     |

### What's printed

One line per request, after the answer is sent:

```
[Debug] MAIN GET /api/v1/cipseq/projects/3f2a…/groups 200 14ms user=8c1e…
[Debug] ENGINE POST /api/v1/cipseq/crypto/encrypt 403 6ms user=8c1e… device=51b0…
[Debug] MAIN DELETE /api/v1/admin/masters/:email 204 9ms key=a71d…
```

The port (`MAIN` or `ENGINE`), the method, the path without its query string, the status, the time taken, and who called: `user=`, `device=`, `key=` (an admin key's id) or `anonymous`. Never a body, a header, a cookie, a token or an email: a path part that could hold one (an email, a token, anything that isn't a plain id) is printed as its name, like `:email` above, and a path that matches no route is printed as `(unmatched)`.

---

## 11. User list (admin key)

`GET /admin/users` lists every account, for an infinite-scroll table with search and filters. Only an admin key can use it. Clicking a row opens the profile in section 9 with the row's `id`.

### Query parameters

All optional.

| Parameter     | Values                                 | Meaning                                                                                                                                         |
| ------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `q`           | Up to 100 characters                   | Part of the name or email, any case (`%` and `_` are matched as typed). An exact user id matches too                                            |
| `plan`        | `free`, `master` or a tier code        | The plan whose limits apply now, as in the profile. A tier code comes from `GET /admin/billing/plans`; an unknown one matches nobody            |
| `accountType` | `INDIVIDUAL`, `COMPANY`, `NONE`        | `NONE`: not chosen yet                                                                                                                          |
| `verified`    | `true`, `false`                        | Whether the email is verified                                                                                                                   |
| `sort`        | `createdAt` (default), `name`, `email` |                                                                                                                                                 |
| `order`       | `asc`, `desc`                          | Default `desc` (newest first) for `createdAt`, `asc` otherwise                                                                                  |
| `limit`       | 1 to 100, default 25                   | Rows per page                                                                                                                                   |
| `cursor`      | The previous page's `nextCursor`       | Leave it out for the first page. It only continues the same `sort` and `order` (`400` otherwise); the other parameters should stay the same too |

### Response

| Field        | Meaning                                                                           |
| ------------ | --------------------------------------------------------------------------------- |
| `users`      | The rows (below), in order                                                        |
| `nextCursor` | Send it as `cursor` to load the next page; `null` on the last page                |
| `total`      | How many users match, on the first page only (no `cursor`); `null` on later pages |

Each row:

| Field                  | Meaning                                           |
| ---------------------- | ------------------------------------------------- |
| `id`, `name`, `email`  | The account                                       |
| `emailVerified`        |                                                   |
| `createdAt`            | When they signed up                               |
| `accountType`          | `INDIVIDUAL`, `COMPANY` or `null`                 |
| `companyName`          | For `COMPANY`, otherwise `null`                   |
| `master`               | Whether they're a master account                  |
| `plan`                 | `{ code, name }`: `master`, `free` or a tier's    |
| `lastSignInAt`         | When their newest stored session began, or `null` |
| `projectsAdministered` | Projects they administer, archived ones included  |
| `devices`              | Active devices (not revoked or deleted)           |

The phone number is never in it. Rows are ordered by the sort column, then by id, so a page never repeats or skips a row while new users sign up. Each request counts toward the key's 30 a minute.

```
GET /api/v1/admin/users?q=acme&plan=free&limit=25
GET /api/v1/admin/users?q=acme&plan=free&limit=25&cursor=<nextCursor>
```

---

## 12. Lifting the rate limits (staging only)

For flood testing. While lifted, **every** rate limit is off on that server, for everyone: per IP, per user, sign-in and sign-up, sending and checking email codes, wrong passwords and passphrases, the engine's limits, and this key's own 30 a minute. Each email code still allows 3 wrong tries, and alert emails stay throttled.

It works only on a server set up for it (`RATE_LIMIT_BYPASS_ALLOWED=true`, a staging server). On production it answers `403`. It always restores itself after the minutes asked for (at most 60); every gateway instance sees the switch within 5 seconds.

### `PUT /admin/rate-limits`

| Field     | Type    | Rules                                                                          |
| --------- | ------- | ------------------------------------------------------------------------------ |
| `lifted`  | boolean | Required: `true` lifts every limit, `false` restores them                      |
| `minutes` | integer | 1 to 60, default 15. How long they stay lifted, from now. Ignored when `false` |

- Lifting again sets a new end time; restoring while they're on changes nothing.
- Audited as `rate_limits.lifted` or `rate_limits.restored` (under the master account that created the key) and emailed to every master account. Running out isn't.
- Lifting while already lifted only moves the end time: it's audited, but no email is sent.
- `403` on a server that doesn't allow it, `400` for invalid fields, `503` if the gateway's Redis is unreachable.

### Response (`GET` and `PUT`)

| Field             | Meaning                                                 |
| ----------------- | ------------------------------------------------------- |
| `allowed`         | Whether this server allows lifting the limits           |
| `lifted`          |                                                         |
| `until`           | When the limits come back, or `null` while they're on   |
| `liftedByUserId`  | The master account that created the key used, or `null` |
| `liftedWithKeyId` | The admin key used, or `null`                           |

---

## Subscription statuses

| Status          | Meaning                                            |
| --------------- | -------------------------------------------------- |
| `CREATED`       | Checkout started, not paid                         |
| `AUTHENTICATED` | Autopay mandate set up, first charge not taken yet |
| `ACTIVE`        | Paid and running                                   |
| `PENDING`       | A renewal is being retried; the tier still applies |
| `HALTED`        | Renewals failed                                    |
| `PAUSED`        | Paused on Razorpay                                 |
| `CANCELLED`     | Ended                                              |
| `COMPLETED`     | Ran its course                                     |
| `EXPIRED`       | Never paid, or a company period ended unpaid       |
