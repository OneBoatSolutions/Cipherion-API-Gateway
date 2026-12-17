# API changes for the frontend, since the write rate limits

These are the gateway's API changes merged into `dev` after `feature/write-rate-limits` (PR #39), up to PR #60 (billing, sections 8 to 8.9; rotation after a revocation, section 12), and #61 (master accounts hidden, section 13, **breaking**). The engine listener's routes, used by the desktop engine, aren't covered here.

- **Base path:** `/api/v1`
- **Auth:** every route needs the session cookie, as before.
- **Admin dashboard:** the admin routes (platform statistics, Terms publishing, billing administration, refunds, users) are in [admin-dashboard-api.md](admin-dashboard-api.md). Section 6 here only points there.
- **Release together:** `DELETE` on projects and groups changed in a breaking way (1.3). The frontend and the gateway must deploy together.

## Summary

| #   | Change                                  | Method and path                                                                                                       | Type                                 | PR                               |
| --- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | -------------------------------- |
| 1.1 | Archive or un-archive a project         | `POST /cipseq/projects/:id/archive`, `/unarchive`                                                                     | New                                  | #44                              |
| 1.2 | Archive or un-archive a group           | `POST /cipseq/projects/:projectId/groups/:groupId/archive`, `/unarchive`                                              | New                                  | #44                              |
| 1.3 | Delete a project or group permanently   | `DELETE /cipseq/projects/:id`, `DELETE /cipseq/projects/:projectId/groups/:groupId`                                   | **Breaking**                         | #44                              |
| 1.4 | Delete a device                         | `DELETE /cipseq/devices/:deviceId`                                                                                    | New (#44), optional body added (#48) | #44, #48                         |
| 2.1 | Leave a group                           | `POST /cipseq/projects/:projectId/groups/:groupId/leave`                                                              | New                                  | #46                              |
| 2.2 | Device operating system                 | `POST /cipseq/devices` (optional `os`)                                                                                | Changed                              | #46                              |
| 2.3 | Profile image link                      | `PATCH /dashboard/profile`, `POST /auth/update-user` (`image`)                                                        | Changed                              | #46                              |
| 3   | New response fields                     | Projects, groups, devices, profile and `GET /workspace`                                                               | Changed                              | #44, #46, #50                    |
| 4   | Refused access alerts                   | Three new notifications, three new routes                                                                             | New                                  | #48                              |
| 5   | Item history                            | `POST /cipseq/projects/:projectId/groups/:groupId/item-history`                                                       | New                                  | #41, #43, #48                    |
| 6   | Platform statistics and admin API keys  | Moved to `admin-dashboard-api.md`                                                                                     | Admin dashboard                      | #44, #49                         |
| 7   | Terms and Conditions                    | `GET /terms/current`, `POST /terms/accept`, a new notification and `403`                                              | New, affects every route             | #52                              |
| 8   | Billing (paid tiers, Razorpay)          | `GET /billing/plans`, `/dashboard/billing…`, `plan` in `GET /workspace`                                               | New                                  | #53                              |
| 8.7 | Company plans (per seat, by invoice)    | `/dashboard/billing/seats`, `/dashboard/billing/invoices/verify`, `seats` in `GET /workspace`                         | New                                  | #54                              |
| 8.8 | Refunds and a paid checkout's `409`     | `refundedMinor` on invoices, `paid_late`, `POST /dashboard/billing/subscriptions`                                     | Changed                              | #55                              |
| 8.9 | The free plan in the plan list          | `GET /billing/plans`                                                                                                  | Changed                              | #56                              |
| 11  | ~~Debug mode~~ **withdrawn**            | Removed: `/master/debug` no longer exists                                                                             | Withdrawn                            | #57, removed in #61 (section 13) |
| 12  | Rotation recommended after a revocation | `KEY_ROTATION_RECOMMENDED` in `GET /workspace` (new `rotationReason`)                                                 | Changed                              | #58                              |
| 13  | Master accounts hidden from users       | `account.limits.master`, `plan.code`, `409 NO_LIMITS`; `/master/debug`, `/master/users`, `/master/admin-keys` removed | **Breaking**                         | #61                              |

### Error bodies

Errors use the usual shape:

```json
{
  "statusCode": 409,
  "message": "The project is already archived",
  "error": "Conflict"
}
```

A free-plan refusal is a `403` with a `code`:

```json
{
  "statusCode": 403,
  "code": "PLAN_LIMIT_REACHED",
  "limit": "projects",
  "max": 3,
  "message": "The free plan allows 3 projects"
}
```

**Rate limit:** every new `POST`, `PATCH` and `DELETE` route counts towards the limit of 60 writes a minute per user. That includes item history, which is a read sent as a `POST`. Over the limit, the answer is `429` with `Retry-After: 60`.

---

## 1. Archive and delete

**Two separate actions:**

- **Archive** hides a project or group, and keeps everything: keys, groups, members and devices. Members lose access, and devices can't encrypt or decrypt in it, until the admin un-archives it.
- **Delete** is permanent. The keys are destroyed, so **nothing encrypted in that project or group can ever be decrypted again**. An item doesn't need to be archived before it can be deleted.

**Who can do what:**

- Only the **project admin** can archive, un-archive or delete.
- Anyone else gets `404`, as if the item didn't exist.
- Only the project admin sees archived items, and only in `GET /workspace` (section 3). For members, archived items disappear.

**What works on an archived item:** only `archive`, `unarchive` and `DELETE`. Every other route answers `404` for it, including `GET /cipseq/projects/:id`, `PATCH`, rotate and invite. Show archived items as read-only, with "Un-archive" and "Delete permanently".

**Older data:** everything that was "deleted" before this release was a soft delete. It now shows as **archived**, and the admin can un-archive it.

### 1.1 Archive / un-archive a project

```
POST /cipseq/projects/:id/archive
POST /cipseq/projects/:id/unarchive
```

There's no request body. Both answer `204 No Content`.

| Status | When                                                                                                                        |
| ------ | --------------------------------------------------------------------------------------------------------------------------- |
| `204`  | Done                                                                                                                        |
| `400`  | `:id` isn't a UUID                                                                                                          |
| `403`  | Un-archive only: `PLAN_LIMIT_REACHED`. Archived projects don't count towards the free plan, so un-archiving checks it again |
| `404`  | No such project, the caller isn't its admin, or it was permanently deleted                                                  |
| `409`  | Archive: `The project is already archived`. Un-archive: `The project is not archived`                                       |

Archiving a project hides all its groups too. Un-archiving brings it back as it was, with its groups.

### 1.2 Archive / un-archive a group

```
POST /cipseq/projects/:projectId/groups/:groupId/archive
POST /cipseq/projects/:projectId/groups/:groupId/unarchive
```

There's no request body. Both answer `204 No Content`.

| Status | When                                                                                                                    |
| ------ | ----------------------------------------------------------------------------------------------------------------------- |
| `204`  | Done                                                                                                                    |
| `403`  | Un-archive only: `PLAN_LIMIT_REACHED` (`limit: "groupsPerProject"`)                                                     |
| `404`  | No such group, or the caller isn't the project admin. Acting admins can't archive                                       |
| `409`  | `The group is already archived` / `The group is not archived` / `The project is archived. Un-archive the project first` |

### 1.3 Delete a project or group permanently ⚠️ BREAKING

```
DELETE /cipseq/projects/:id
DELETE /cipseq/projects/:projectId/groups/:groupId
Content-Type: application/json

{ "confirmName": "Payments" }
```

**What changed:**

- `DELETE` used to be a soft delete and needed no body. That behaviour is now **archive** (1.1, 1.2).
- `DELETE` is now permanent, and needs a body with `confirmName`. It must be the item's **exact current name**: case-sensitive, nothing trimmed, at most 100 characters.

**Suggested UI:** a confirmation dialog where the user types the name. Enable the button only while what they typed equals the name exactly. Warn them that encrypted data in it can never be decrypted again.

| Status | When                                                                           |
| ------ | ------------------------------------------------------------------------------ |
| `204`  | Deleted                                                                        |
| `400`  | `confirmName must be the exact name`, or it's missing                          |
| `404`  | No such item, the caller isn't the project admin, or it's already deleted      |
| `409`  | `An envelope job is running in this project/group. Try again when it finishes` |

**Notes:**

- It works on live and archived items alike.
- Deleting a project deletes all its groups.
- A deleted item disappears from every response, `GET /workspace` included, and can't be restored.

### 1.4 Delete a device (owner only)

```
DELETE /cipseq/devices/:deviceId
Content-Type: application/json

{ "lost": true, "signOutEverywhere": true }
```

The body is **optional**. With no body, it does the following:

- everything "revoke everywhere" does, if the device isn't already revoked: the device loses every group it was in, its approvals and its certificate;
- after that, the device disappears from `GET /workspace`;
- its id can't be registered again.

**Optional fields:**

| Field               | Default | What it does                                                                                                                                                                                                                                         |
| ------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lost`              | `false` | "This device was lost or stolen". The admins of every group the device was in are alerted straight away (`DEVICE_LOST`, section 4). The project admin is asked to rotate the key of each group the device had a key for (`KEY_ROTATION_RECOMMENDED`) |
| `signOutEverywhere` | `false` | "Sign me out everywhere". Ends every other session of the user, in every browser and app, before deleting. The session making the request stays signed in                                                                                            |

| Status | When                                                                                                               |
| ------ | ------------------------------------------------------------------------------------------------------------------ |
| `204`  | Deleted                                                                                                            |
| `400`  | A field isn't `true` or `false`                                                                                    |
| `404`  | Not the caller's device, no such device, or it's already deleted                                                   |
| `503`  | `signOutEverywhere` only: the other sessions couldn't be ended. **Nothing was deleted**, so the user can try again |

**Suggested UI:** in the delete dialog, add the two checkboxes. When "lost or stolen" is ticked, suggest ticking "sign me out everywhere" too.

`POST /cipseq/devices/:deviceId/revoke` is unchanged. A revoked device stays listed with `status: "REVOKED"`; a deleted one is gone.

---

## 2. Groups, devices and profile

### 2.1 Leave a group

```
POST /cipseq/projects/:projectId/groups/:groupId/leave
```

There's no request body. It answers `204 No Content`.

- **Who can leave:** a member or the group's acting admin.
- **What happens:** the same as being revoked. Their devices lose the group, and the group's keys don't change. If the acting admin leaves, the group has no acting admin until the project admin assigns one.

| Status | When                                                                           |
| ------ | ------------------------------------------------------------------------------ |
| `204`  | Left                                                                           |
| `400`  | `The project admin can't leave a group`. Hide the button for the project admin |
| `404`  | Not in the group, or the group is archived or deleted                          |

### 2.2 Device operating system

`POST /cipseq/devices` (registration) takes a new optional field, `os`:

```json
{
  "deviceId": "dvc_…",
  "publicKey": "…",
  "name": "Work laptop",
  "os": "WINDOWS"
}
```

- **Values:** `WINDOWS`, `MACOS`, `LINUX`, `ANDROID`, `IOS`, `OTHER`. Anything else answers `400`.
- **When it's set:** at registration only; it can't be changed later.
- **Optional:** leave it out, and it's stored as `null`. Show a generic icon for `null`.

It's returned as `os` (section 3).

### 2.3 Profile image (link only)

The gateway stores **only a link**. The frontend uploads the image somewhere, sets the link, and loads the image from it. The gateway never fetches or checks the image itself.

```
PATCH /dashboard/profile
Content-Type: application/json

{ "image": "https://cdn.example.com/avatars/ada.png" }
```

- **A valid `image`:**
  - an `https://` URL;
  - with a host name;
  - with no `user:password@` in it;
  - at most 2048 characters.
- **`"image": null`** removes the image.
- **Leaving `image` out** keeps the current one.
- **Sending `name` too:** `name` can be sent in the same request, as before.
- **An invalid value** gets `400` with the message `image must be an https URL of at most 2048 characters, or null to remove it`.
- **Response:** the updated profile, including `image`.

Better Auth's `POST /auth/update-user` accepts `image` with the same rules. Sign-up (`POST /auth/sign-up/email`) still refuses `image` with `400` (`Set the profile image after signing up`).

**Privacy note:** other group members see the link and their browsers load it, so whoever hosts the image can see their IP addresses. Prefer a host we control.

---

## 3. Fields added to responses

| Where                                                                                     | New field    | Values                                                                                                                                |
| ----------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Every project response: `POST`/`GET`/`PATCH /cipseq/projects…` and `workspace.projects[]` | `archivedAt` | `null` when live, or an ISO date                                                                                                      |
| Every group response: `POST`/`PATCH …/groups…` and `workspace.projects[].groups[]`        | `archivedAt` | `null` when live, or an ISO date                                                                                                      |
| Device responses (`POST /cipseq/devices`) and `workspace.devices[]`                       | `os`         | `WINDOWS` … `OTHER`, or `null`                                                                                                        |
| `workspace.devices[]`                                                                     | `revokedAt`  | When the device was revoked everywhere. `null` unless `status` is `REVOKED`                                                           |
| `workspace.devices[].groups[]`                                                            | `approvedAt` | When the project admin approved it for that group. `null` if it was never approved: pending, rejected, or revoked while still pending |
| `workspace.devices[].groups[]`                                                            | `revokedAt`  | When its access to that group was revoked. `null` unless that group's `status` is `REVOKED`                                           |
| `workspace.projects[].groups[].devices[]` (the project admin's list of a group's devices) | `os`         | As above                                                                                                                              |
| `workspace.projects[].groups[].devices[]`                                                 | `approvedAt` | When the project admin approved it. `null` while pending                                                                              |
| `GET`/`PATCH /dashboard/profile` and `workspace.profile`                                  | `image`      | URL, or `null`                                                                                                                        |
| `workspace.projects[].groups[].members[]`                                                 | `image`      | URL, or `null`; also `null` if the account no longer exists                                                                           |

### `GET /workspace`: what changed

**For the project admin:**

- `projects` now includes their **archived** projects, with `archivedAt` set and `role: "ADMIN"`, and those projects' groups.
- Each project's `groups` now includes its **archived** groups.
- For an "Archived" section, filter on `archivedAt !== null`.
- An archived item has no open invitations, no device approvals and no notifications, so its `pendingInvitations` and `devices` arrays are empty.

**For members and acting admins:** archived projects and groups aren't included at all, as if they didn't exist.

**For everyone:**

- Permanently deleted projects and groups are never included.
- Deleted devices are never in `devices`.
- New notification types: see section 4.

### Example: a device in `workspace.devices[]`

```json
{
  "id": "dvc_…",
  "name": "Work laptop",
  "os": "MACOS",
  "status": "ACTIVE",
  "revokedAt": null,
  "groups": [
    {
      "projectId": "9a1b…",
      "groupId": "3f0c…",
      "groupName": "Finance",
      "status": "APPROVED",
      "approvedAt": "2026-11-06T06:36:46.000Z",
      "revokedAt": null
    },
    {
      "projectId": "9a1b…",
      "groupId": "7d21…",
      "groupName": "Payroll",
      "status": "REVOKED",
      "approvedAt": "2026-11-02T08:00:00.000Z",
      "revokedAt": "2026-12-01T12:30:00.000Z"
    }
  ]
}
```

Only the fields that changed are shown: the other device and group fields are unchanged.

---

## 4. Refused access alerts

The gateway now records refused attempts from devices CipSeQ knows, and alerts the right people:

- a device asking for a group it isn't approved for;
- a revoked or deleted device being used again;
- a device that was deleted as lost or stolen (1.4) being used again.

Recipients also get an email, at most one an hour per device and group.

### 4.1 New notifications in `GET /workspace`

Three new `type`s in `notifications[]`:

| `type`                     | Who gets it                                                                          | Fields                                                                                                                                                                                                                               | Goes away when                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `ACCESS_REFUSED`           | The project admin and the group's acting admin. For a removed device, also its owner | `refusalReason`, `deviceId`, `deviceName`, `deviceOs`, `deviceUserName`, `attemptCount`, `lastAttemptAt`, `createdAt`, and `projectId`, `projectName`, `groupId`, `groupName` (left out on the owner's alert about their own device) | The user dismisses it (4.2)                                                                                      |
| `DEVICE_LOST`              | The project admin and acting admin of each group a device deleted as lost was in     | `refusalReason: "DEVICE_LOST"`, `deviceId`, `deviceName`, `deviceOs`, `deviceUserName`, the group's fields, `createdAt`                                                                                                              | Dismissed. If the device is used later, the same notification turns into `ACCESS_REFUSED` with an `attemptCount` |
| `KEY_ROTATION_RECOMMENDED` | The project admin                                                                    | `projectId`, `projectName`, `groupId`, `groupName`, `deviceId`, `deviceName`, `deviceOs`, `deviceUserName`, `keyVersion`, `rotationReason` (section 12), `createdAt` (when it happened)                                              | The group's key is rotated past `keyVersion`, or the admin dismisses it (4.2)                                    |

**`refusalReason` values:**

- `NOT_APPROVED_FOR_GROUP`: "{deviceUserName}'s {deviceName} tried to use {groupName}, but isn't approved for it".
- `DEVICE_REMOVED`: "{deviceName}, which was removed, was used again".
- `DEVICE_LOST`: "{deviceName}, reported lost or stolen, was used again" (or, on `DEVICE_LOST`, "was reported lost or stolen").

`attemptCount` counts the attempts since the alert opened; dismissing starts a new count. Show it as, for example, "3 attempts, latest {lastAttemptAt}".

### 4.2 New routes

| Method and path                                                                               | Who                                       | Answer                                                                                                                                                 |
| --------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /cipseq/access-refusals/notices/:noticeId/dismiss`                                      | The recipient                             | `204`. Dismisses `ACCESS_REFUSED` or `DEVICE_LOST`; `:noticeId` is the notification's `id`. A repeat click also answers `204`                          |
| `POST /cipseq/projects/:projectId/groups/:groupId/rotation-recommendations/:deviceId/dismiss` | Project admin                             | `204`. Dismisses `KEY_ROTATION_RECOMMENDED`; `:deviceId` is the notification's `deviceId`. `403` for a member, `404` if there's no such recommendation |
| `GET /cipseq/projects/:projectId/groups/:groupId/access-refusals`                             | Project admin or the group's acting admin | `200` with `{ refusals, truncated }`, newest first, at most 500. `403` for other members, `404` for outsiders                                          |

Each refusal in the list:

```json
{
  "id": "…",
  "reason": "NOT_APPROVED_FOR_GROUP",
  "userId": "…",
  "userName": "Grace Hopper",
  "deviceId": "dvc_…",
  "deviceName": "Old laptop",
  "deviceOs": "WINDOWS",
  "operation": "DECRYPT",
  "createdAt": "2026-12-04T10:00:00.000Z"
}
```

`operation` is `null` for `DEVICE_REMOVED` and `DEVICE_LOST`.

---

## 5. Item history

Every encrypt and decrypt of one encrypted item in one group, for support and spotting unusual activity.

```
POST /cipseq/projects/:projectId/groups/:groupId/item-history
Content-Type: application/json

{ "itemHash": "ih1.GsrWLAgyaOF6B9rk1TuEYFgw8ulLQvJ37QIgpKNmoJI" }
```

- **Who:** the project admin and the group's acting admin.
- **Why a `POST`:** the item's hash stays out of URLs, browser history and logs. Don't put it in a frontend route or query string either.
- **`itemHash`:** `ih1.` or `ihf1.` followed by 43 base64url characters. The engine computes it from an encrypted token; the gateway never sees the token itself.

**Response `200`:**

```json
{
  "operations": [
    {
      "requestId": "0b9f6c2e-4d1a-4c3b-9e8f-7a6b5c4d3e2f",
      "operation": "ENCRYPT",
      "userId": "…",
      "deviceId": "dvc_…",
      "gdekVersion": 7,
      "dataKind": "FILE",
      "mimeType": "application/pdf",
      "sizeBytes": 482113,
      "requestedAt": "2026-11-30T10:00:00.000Z",
      "receivedAt": "2026-11-30T10:00:00.012Z",
      "outcome": "SUCCEEDED",
      "errorCode": null,
      "durationMs": 41,
      "completedAt": "2026-11-30T10:00:00.060Z",
      "reportedAt": "2026-11-30T10:00:00.081Z"
    }
  ],
  "refusals": [
    {
      "operation": "DECRYPT",
      "userId": "…",
      "deviceId": "dvc_…",
      "refusedAt": "2026-12-01T09:00:00.000Z"
    }
  ],
  "truncated": false
}
```

| Field                        | Meaning                                                                                                                                   |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `operations`                 | Oldest first: the encrypt, then every decrypt. At most 500                                                                                |
| `dataKind`                   | `TEXT`, `FILE` or `STREAM`. `mimeType` is set only for `FILE`                                                                             |
| `outcome`                    | `PENDING` until the engine reports the result, `SUCCEEDED`, `FAILED` (with `errorCode`), or `UNKNOWN` if no result came within 10 minutes |
| `requestedAt`, `completedAt` | The device's clock                                                                                                                        |
| `receivedAt`, `reportedAt`   | The gateway's clock                                                                                                                       |
| `refusals`                   | Attempts on this item by devices not approved for the group, oldest first                                                                 |
| `truncated`                  | `true` when there are more than 500 operations                                                                                            |

| Status | When                                                 |
| ------ | ---------------------------------------------------- |
| `200`  | The history, possibly empty                          |
| `400`  | `itemHash` doesn't match the pattern                 |
| `403`  | A member who isn't a group admin                     |
| `404`  | No such project or group, or one the caller isn't in |

**Show the values as the device's claims, not proof.** Everything except `receivedAt` and `reportedAt` comes from the device. `userId` and `deviceId` come from the session and the certificate.

---

## 6. Platform statistics and admin API keys (master accounts)

Moved to [admin-dashboard-api.md](admin-dashboard-api.md), sections 1 and 2, with the other master and admin routes.

---

## 7. Terms and Conditions

Merged in #52. **This affects every signed-in user**, so the accept screen must ship before the first version is published.

### 7.1 How it works

- Management publishes versions from the admin dashboard (with an admin API key, not from this frontend). The newest one is current.
- **Existing users** have 30 days to accept a new version. Until then, `GET /workspace` has a notification about it, and everything keeps working.
- **New users** (signed up after the version was published) must accept it before anything else.
- **After the deadline**, until they accept, every signed-in route answers `403` with `code: "TERMS_NOT_ACCEPTED"`. Only these keep working: sign-in, sign-out, `GET /workspace`, `GET /terms/current` and `POST /terms/accept`.
- Until the first version is published, nothing changes.

### 7.2 Routes

```
GET /terms/current
```

No session needed, so the sign-up page can show it too. It answers `200`:

```json
{
  "id": "6f1c…",
  "version": "2026-12",
  "content": "# Terms and Conditions\n\n…",
  "contentSha256": "9f86d0…",
  "publishedAt": "2026-12-05T10:00:00.000Z"
}
```

`content` is Markdown: render it. `404` means no version is published yet.

```
POST /terms/accept
Content-Type: application/json

{ "termsVersionId": "6f1c…" }
```

Send the `id` of the version the user read. It answers `200` with `{ termsVersionId, version, acceptedAt }`.

| Status | When                                                                                                |
| ------ | --------------------------------------------------------------------------------------------------- |
| `200`  | Accepted, or already accepted (the first `acceptedAt` is kept)                                      |
| `400`  | `termsVersionId` isn't a UUID                                                                       |
| `404`  | No such version, or none is published                                                               |
| `409`  | A newer version was published since it was read. Fetch `GET /terms/current` again and show that one |

### 7.3 In `GET /workspace`

A new notification `type`, `TERMS_ACCEPTANCE_REQUIRED`:

```json
{
  "type": "TERMS_ACCEPTANCE_REQUIRED",
  "id": "6f1c…",
  "termsVersion": "2026-12",
  "acceptBy": "2027-01-04T10:00:00.000Z",
  "createdAt": "2026-12-05T10:00:00.000Z"
}
```

- `id` is the version to accept, and `createdAt` is when it was published.
- It stays until the user accepts. It has no dismiss.
- For a new user, `acceptBy` is when they signed up, so it's already past.

### 7.4 The `403`

```json
{
  "statusCode": 403,
  "error": "Forbidden",
  "code": "TERMS_NOT_ACCEPTED",
  "termsVersionId": "6f1c…",
  "version": "2026-12",
  "acceptBy": "2027-01-04T10:00:00.000Z",
  "message": "Accept the Terms and Conditions to continue"
}
```

Handle it globally, like `401`: on any `403` with this `code`, show the accept screen, then retry.

---

## 8. Billing: paid tiers through Razorpay

Merged in #53; company plans (8.7) in #54. Indian customers pay in INR, monthly or yearly, in **Razorpay Checkout** (Razorpay's own popup). Card and UPI details never pass through the frontend's code or the gateway. Management creates the tiers and prices from the admin dashboard; this frontend only shows and buys them.

### 8.1 Is billing on?

`GET /dashboard/billing` answers `available: false` while the gateway has no Razorpay keys. Hide the pricing and subscribe buttons then; every billing write would answer `503` with `code: "BILLING_UNAVAILABLE"`.

### 8.2 Routes

| Method | Path                                      | Session | What it does                                                       |
| ------ | ----------------------------------------- | ------- | ------------------------------------------------------------------ |
| `GET`  | `/billing/plans`                          | No      | Tiers on offer, with their prices and limits, for the pricing page |
| `GET`  | `/dashboard/billing`                      | Yes     | `{ available, plan, subscription, details }`                       |
| `PUT`  | `/dashboard/billing/details`              | Yes     | `{ billingState, gstin? }`: needed once before subscribing         |
| `POST` | `/dashboard/billing/subscriptions`        | Yes     | `{ priceId }`: returns what Checkout needs                         |
| `POST` | `/dashboard/billing/subscriptions/verify` | Yes     | The three values from Checkout's handler                           |
| `POST` | `/dashboard/billing/cancel`               | Yes     | Cancels at the end of the paid period                              |
| `GET`  | `/dashboard/billing/invoices`             | Yes     | Paid invoices, with a link to Razorpay's GST invoice               |

`GET /billing/plans` answers:

```json
[
  {
    "id": "0193…",
    "code": "pro",
    "name": "Pro",
    "description": "For small teams",
    "limits": {
      "projects": 10,
      "groupsPerProject": 20,
      "peoplePerGroup": 50,
      "devices": 10,
      "encryptionsPerMonth": null,
      "decryptionsPerMonth": null
    },
    "prices": [
      {
        "id": "0194…",
        "period": "MONTHLY",
        "currency": "INR",
        "amountMinor": 99900
      },
      {
        "id": "0195…",
        "period": "YEARLY",
        "currency": "INR",
        "amountMinor": 999900
      }
    ]
  }
]
```

- `amountMinor` is in **paise**, GST included: `99900` is ₹999.00.
- A `null` limit means unlimited. The free plan's limits are in `GET /workspace` (`account.limits`), as before.

### 8.3 Subscribing, step by step

1. **Account type.** If `GET /dashboard/account-type` has no type yet, ask for it first (`PUT /dashboard/account-type`). Otherwise subscribing answers `409` with `code: "ACCOUNT_TYPE_REQUIRED"`.
   1b. **Phone number.** The free plan needs none, but paying does: Razorpay asks for one on every payment. If `phoneNumber` is `null` in `GET /dashboard/profile`, ask for it and send `PATCH /dashboard/profile { "phoneNumber": "+919876543210" }` (international format: `+`, country code, number, no spaces; `400` otherwise). Show it, with a way to change or remove it (`null`), on the profile page too. Without it, both the billing details and subscribing answer `409` with `code: "PHONE_REQUIRED"`.
2. **Billing details.** If `details` is `null` in `GET /dashboard/billing`, ask for the state and, for a company, the GSTIN, and send `PUT /dashboard/billing/details`:

   ```json
   { "billingState": "27", "gstin": "27AAPFU0939F1ZV" }
   ```

   `billingState` is the **GST state code** (`27` Maharashtra, `29` Karnataka, `07` Delhi, `33` Tamil Nadu; the full list is in the API docs). `gstin` is optional, and its first two digits must be the state code, or it answers `400`. Without it subscribing answers `409` with `code: "BILLING_DETAILS_REQUIRED"`.

3. **Start the subscription:** `POST /dashboard/billing/subscriptions { "priceId": "0194…" }` answers `200`:

   ```json
   {
     "subscriptionId": "0196…",
     "provider": "RAZORPAY",
     "providerSubscriptionId": "sub_Nq…",
     "keyId": "rzp_test_…",
     "planName": "Pro",
     "period": "MONTHLY",
     "amountMinor": 99900,
     "currency": "INR",
     "prefill": {
       "name": "Ada Lovelace",
       "email": "ada@cipherion.com",
       "contact": "+919876543210"
     }
   }
   ```

4. **Open Razorpay Checkout** (load `https://checkout.razorpay.com/v1/checkout.js`):

   ```js
   new Razorpay({
     key: res.keyId,
     subscription_id: res.providerSubscriptionId,
     // No customer_id: the gateway links the customer when it creates the
     // subscription, and Razorpay refuses customer_id here on card payments.
     name: 'Cipherion',
     description: `${res.planName} (${res.period.toLowerCase()})`,
     // From the response: without it, Razorpay asks for the phone and email again.
     prefill: res.prefill,
     handler: (payment) => verify(payment),
   }).open();
   ```

5. **Verify.** Send Checkout's handler values unchanged:

   ```
   POST /dashboard/billing/subscriptions/verify
   { "razorpay_payment_id": "pay_…", "razorpay_subscription_id": "sub_…", "razorpay_signature": "…" }
   ```

   It answers `200` with the same body as `GET /dashboard/billing`, now with the paid plan. Then reload `GET /workspace`, whose limits have changed.

- **Closing Checkout without paying** changes nothing. Starting again with the same price reuses the same subscription; another price replaces it.
- If `verify` fails or is never called (the tab closed), Razorpay tells the gateway on its own within a minute or so. Show "Payment received, activating…" and poll `GET /dashboard/billing` for a short while.
- A UPI mandate can take a moment: `subscription.status` may be `AUTHENTICATED` before `ACTIVE`.

**Errors from the subscribe route**

| Status | `code`                                          | When                                                                                                                                          |
| ------ | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `404`  | –                                               | The price isn't on offer any more. Reload `GET /billing/plans`                                                                                |
| `409`  | `ACCOUNT_TYPE_REQUIRED`                         | Step 1                                                                                                                                        |
| `409`  | `PHONE_REQUIRED`                                | Step 1b (also from `PUT /dashboard/billing/details`)                                                                                          |
| `409`  | `BILLING_DETAILS_REQUIRED`                      | Step 2                                                                                                                                        |
| `409`  | `SUBSCRIPTION_EXISTS`                           | A paid subscription exists. It must end first (no plan changes yet). Also when an earlier checkout turns out to be paid (8.8): reload billing |
| `409`  | `NO_LIMITS` (was `MASTER_ACCOUNT`, section 13)  | The account has no limits (`account.limits.master` is `true`). Hide the pricing for it                                                        |
| `502`  | `BILLING_PROVIDER_ERROR`                        | Razorpay refused. Show "Try again later"                                                                                                      |
| `503`  | `BILLING_UNAVAILABLE`, `BILLING_PROVIDER_ERROR` | Billing off, or Razorpay unreachable                                                                                                          |

### 8.4 `GET /dashboard/billing`

```json
{
  "available": true,
  "plan": {
    "code": "pro",
    "name": "Pro",
    "status": "ACTIVE",
    "currentPeriodEnd": "2027-01-07T10:00:00.000Z",
    "cancelAtPeriodEnd": false
  },
  "subscription": {
    "id": "0196…",
    "status": "ACTIVE",
    "planCode": "pro",
    "planName": "Pro",
    "period": "MONTHLY",
    "amountMinor": 99900,
    "currency": "INR",
    "currentPeriodStart": "2026-12-07T10:00:00.000Z",
    "currentPeriodEnd": "2027-01-07T10:00:00.000Z",
    "cancelAtPeriodEnd": false,
    "cancelledAt": null,
    "endedAt": null,
    "createdAt": "2026-12-07T09:58:00.000Z"
  },
  "details": {
    "gstin": null,
    "billingState": "27",
    "updatedAt": "2026-12-07T09:57:00.000Z"
  }
}
```

- `plan` is what applies **now**: `code` is `free`, `unlimited` (no limits at all; was `master`, section 13), or a tier's code. Use it for the badge and the "current plan" page.
- `subscription` is the newest one, even an ended or abandoned one. Show its status when `plan.code` is `free` but a subscription exists:

  | `subscription.status`               | Show                                                                         |
  | ----------------------------------- | ---------------------------------------------------------------------------- |
  | `CREATED`                           | Nothing (checkout opened and not finished)                                   |
  | `AUTHENTICATED`                     | "Activating…"                                                                |
  | `ACTIVE`                            | Renews on `currentPeriodEnd`, or ends then if `cancelAtPeriodEnd`            |
  | `PENDING`                           | "Renewal payment failed, retrying. Check your card or UPI mandate"           |
  | `HALTED`                            | "Stopped after failed payments. You're on the free plan." Offer to subscribe |
  | `CANCELLED`, `COMPLETED`, `EXPIRED` | Ended. Offer to subscribe again                                              |

### 8.5 Cancel and invoices

- `POST /dashboard/billing/cancel` (no body) answers `200` with the summary, `cancelAtPeriodEnd: true`. The tier stays until `currentPeriodEnd`, then the free plan applies. Nothing is refunded or deleted. There's no undo yet: to continue, subscribe again after it ends. `404` without a paid subscription.
- `GET /dashboard/billing/invoices` lists `{ id, subscriptionId, amountMinor, taxMinor, currency, status, periodStart, periodEnd, invoiceUrl, paidAt }`, newest first. Open `invoiceUrl` in a new tab for the GST invoice; Razorpay also emails it. `periodStart` and `periodEnd` are the period the payment covers. They can be `null` for a few seconds after a payment (Razorpay sends the period separately), so sort by `paidAt` and show the period when it's there.

### 8.6 In `GET /workspace`

`account.limits` has a new `plan` object, the same as `plan` in 8.4. The maximums in `account.limits` are now the tier's when the user has one, and `null` means unlimited for a tier too, not only for an account with no limits. A refusal names the tier: `"The Pro plan allows 10 projects"`.

### 8.7 Company plans: seats paid by invoice

A `COMPANY` account buys **seats**, at a price per seat (₹99 a month, say), and pays each period in advance by a Razorpay invoice instead of autopay. Same Checkout popup, opened with the invoice's `order_id`.

- **Which tiers to show:** each tier in `GET /billing/plans` has `accountType` (`INDIVIDUAL` or `COMPANY`), and each price `collection` (`AUTOPAY` or `INVOICE`). Show a company account only `COMPANY` tiers, priced "per seat", and an individual only the others; the wrong one answers `409 ACCOUNT_TYPE_MISMATCH`.
- **A seat** is one person in any live group of the company admin's projects: the admin, each member and each open invitation. One person in several groups holds one seat. `GET /workspace` has `account.limits.seats: { max, used }` on a company plan, `null` otherwise. Inviting past `max` answers `403 PLAN_LIMIT_REACHED` with `limit: "seats"`: offer **Add seats**.

**Subscribing**

1. Steps 1 to 2 of 8.3 as before (account type `COMPANY`, phone number, billing details with the GSTIN).
2. Ask how many seats (at least `seats.used`), then `POST /dashboard/billing/subscriptions { "priceId": "…", "seats": 40 }`. It answers `200`:

   ```json
   {
     "subscriptionId": "0196…",
     "collection": "INVOICE",
     "providerSubscriptionId": null,
     "keyId": "rzp_test_…",
     "planName": "Business",
     "period": "MONTHLY",
     "seats": 40,
     "amountMinor": 396000,
     "currency": "INR",
     "prefill": { "name": "…", "email": "…", "contact": "+91…" },
     "invoice": {
       "id": "0197…",
       "kind": "PERIOD",
       "status": "issued",
       "seats": 40,
       "amountMinor": 396000,
       "dueAt": "2026-12-15T10:00:00.000Z",
       "providerOrderId": "order_Nq…",
       "invoiceUrl": "https://rzp.io/i/…"
     }
   }
   ```

   `409 SEATS_IN_USE` (with `seatsUsed`) if fewer seats than people already in the groups; `400` without `seats`.

3. Open Checkout with the order, not a subscription:

   ```js
   new Razorpay({
     key: res.keyId,
     order_id: res.invoice.providerOrderId,
     name: 'Cipherion',
     description: `${res.planName}: ${res.seats} seats`,
     prefill: res.prefill,
     handler: (payment) => verifyInvoice(payment),
   }).open();
   ```

4. `POST /dashboard/billing/invoices/verify { "razorpay_payment_id": "pay_…", "razorpay_order_id": "order_…", "razorpay_signature": "…" }` answers with the billing summary, now with the plan. The company can also pay later from the emailed invoice or `invoiceUrl`; the webhook then does the same. The first invoice can be paid for 7 days.

**Changing seats:** `POST /dashboard/billing/seats { "seats": 45 }` answers `{ billing, invoice }`.

- **More seats:** `invoice` is a `SEATS` invoice for the added seats for the days left in the period (today counts), at least ₹1. Pay it in Checkout with its `providerOrderId`, then `…/invoices/verify`. The seats are added once it's paid. Show the amount before confirming: `added × price × daysLeft / daysInPeriod`.
- **Fewer seats:** `invoice` is `null` and `billing.subscription.nextSeats` is set: the lower count applies from the next period, never refunded. `409 SEATS_IN_USE` below the seats in use: remove people first. Sending the current number cancels a pending lower count.
- `409 SEAT_CHANGE_UNSUPPORTED` on an individual plan, or before the first invoice is paid.

**In `GET /dashboard/billing`:** `subscription` has `collection`, `seats`, `nextSeats` and `paymentTermsDays`; the summary has `keyId` (for Checkout) and `seats: { max, used }` (or `null`).

**Renewal:** the next period's invoice is issued 7 days before the period ends, emailed by Razorpay, and listed in `GET /dashboard/billing/invoices` with `status: "issued"` and its `dueAt`. Show a "Pay now" button on `issued` invoices (Checkout with its `providerOrderId`). Unpaid at the period end: `subscription.status` becomes `PENDING` for 3 days ("Your invoice is overdue"), then `EXPIRED`, and the free plan's limits apply. Invoices now have `kind` (`PERIOD`, `SEATS`), `seats` and `dueAt`.

**Cancel** works as before: no further invoice, and the plan ends with its period.

### 8.9 The free plan in the plan list

`GET /billing/plans` now lists the free plan first: `code: "free"`, its `name`, `description` and `limits`, and `prices: []`. Its limits are set from the admin dashboard and can change, so read them here instead of hard-coding them. A limit refusal still says "The free plan allows …".

### 8.8 Refunds, and a payment that went through in another tab

Small changes for customers. The refund work itself (alerts, lookups, refunds) is in the admin API: [admin-dashboard-api.md](admin-dashboard-api.md), sections 6 and 7.

- **Invoices have `refundedMinor`:** in `GET /dashboard/billing/invoices` (and every invoice object), the paise refunded or on their way back; `0` when nothing was refunded. Show "Refunded ₹X" on the invoice when it's above `0`. The refund goes back to the card or account that paid, in 5–7 working days, and the customer is emailed.
- **A new invoice `status`, `paid_late`:** an invoice paid after Cipherion had cancelled it (a race with a cancel). Nothing was started with it, and it is refunded by hand. Show it as "Paid, being refunded".
- **Subscribing again while a payment is in flight:** when the customer picks another price (or seat count) while an earlier checkout was in fact just paid (another tab, the webhook not here yet), `POST /dashboard/billing/subscriptions` now answers `409 SUBSCRIPTION_EXISTS` with "Your earlier payment went through, so that plan is now active", and cancels nothing. Reload `GET /dashboard/billing` to show the active plan. Before, the paid checkout was cancelled and the customer charged twice.

---

## 9. Other notes

- **API docs:** `/api/v1/docs` no longer lists Better Auth routes that never worked here: `/auth/change-email`, `/auth/delete-user` (and its callback), `/auth/reset-password/{token}` and `/auth/one-time-token/generate`. Their behaviour hasn't changed. If the frontend calls any of them, it was already getting an error.
- **Desktop sign-in** (`/auth/desktop/start`, `/begin`, `/finish`) is now in the API docs too. Its behaviour hasn't changed.

---

## 10. Checklist for the frontend

**Archive and delete**

- [ ] Replace "Delete" on projects and groups with two actions: **Archive** (`POST …/archive`) and **Delete permanently** (`DELETE` with `confirmName`, behind a type-the-name dialog).
- [ ] Add an "Archived" view for the project admin (`archivedAt !== null` in `GET /workspace`), with **Un-archive** and **Delete permanently**.
- [ ] Handle `403 PLAN_LIMIT_REACHED` on un-archive, and `409` on group un-archive while the project is archived.

**Devices, groups and profile**

- [ ] Add **Delete device** to the user's device list (as well as Revoke), with "This device was lost or stolen" and "Sign me out everywhere" checkboxes; handle `503`.
- [ ] Show the device OS (`os`, with a fallback for `null`) in the device list and in device approvals.
- [ ] Show when each device was approved and revoked (`approvedAt`, `revokedAt`), per group and for the device.
- [ ] Add **Leave group** for members and acting admins. Hide it for the project admin.
- [ ] Add a profile image: upload it, then `PATCH /dashboard/profile { image }`. Remove it with `image: null`. Show `image` for the profile and for group members, with an initials fallback for `null`.

**Refused access and item history**

- [ ] Show `ACCESS_REFUSED`, `DEVICE_LOST` and `KEY_ROTATION_RECOMMENDED`, with a dismiss action on each.
- [ ] `KEY_ROTATION_RECOMMENDED`: link to the group's rotate action.
- [ ] A "Refused attempts" tab on the group page, for the project admin and acting admin.
- [ ] An "Item history" lookup on the group page, for the same admins, showing `operations` and `refusals`.

**Terms and Conditions**

- [ ] An accept screen: render `GET /terms/current` (Markdown), then `POST /terms/accept` with its `id`; on `409`, reload and show the newer version.
- [ ] Show the terms on the sign-up page from `GET /terms/current` (no session needed).
- [ ] Show `TERMS_ACCEPTANCE_REQUIRED` from `GET /workspace` with its `acceptBy`, linking to the accept screen.
- [ ] Handle `403` with `code: "TERMS_NOT_ACCEPTED"` on any route: open the accept screen, then retry.

**Billing**

- [ ] A pricing page from `GET /billing/plans` (no session), prices in rupees from paise, `null` limits as "Unlimited". Hidden when `available` is `false` and when `account.limits.master` is `true`.
- [ ] Before subscribing: the account type, the phone number (if `phoneNumber` is `null`), then a billing details form (GST state, optional GSTIN).
- [ ] A phone number field on the profile page (`PATCH /dashboard/profile { phoneNumber }`, `null` removes it). Not asked of free users.
- [ ] Subscribe: `POST /dashboard/billing/subscriptions`, Razorpay Checkout with the response's `prefill`, then `…/verify`; poll `GET /dashboard/billing` if verify fails.
- [ ] A billing page: current plan, renewal or end date, the status messages in 8.4, **Cancel** with a confirm, and the invoice list.
- [ ] Use `account.limits.plan` in `GET /workspace` for the plan badge, and show refusals' `message` as is (it names the tier).

**Company plans (8.7)**

- [ ] Show company accounts only `COMPANY` tiers, priced per seat, with a seats field (at least `seats.used`).
- [ ] Subscribe with `seats`, open Checkout with `invoice.providerOrderId`, then `…/invoices/verify`.
- [ ] Seats on the billing page: `seats.used` of `seats.max`, `nextSeats` if set, and **Change seats** (prorated amount shown before paying more; fewer from the next period).
- [ ] Handle `403` with `limit: "seats"` on invitations: offer **Add seats**.

**The free plan (8.9)**

- [ ] On the pricing page, show the free plan from `GET /billing/plans` (the entry with `code: "free"` and no prices) instead of hard-coded limits.

**Refunds (8.8)**

- [ ] On invoices, show "Refunded ₹X" when `refundedMinor > 0`, and "Paid, being refunded" for `status: "paid_late"`.
- [ ] On `409 SUBSCRIPTION_EXISTS` while switching plans, show its `message` and reload the billing page.
- [ ] Invoices: **Pay now** on `issued` ones, with their due date; `PENDING` on an invoice plan means "invoice overdue".

**Rotation after a revocation (12)**

- [ ] Show `KEY_ROTATION_RECOMMENDED` with its `rotationReason`, after revocations as well as lost devices.

**Master accounts hidden (13), breaking**

- [ ] Don't build the debug mode switch (section 11 is withdrawn); remove it if it exists.
- [ ] Read `account.limits.master` as present only when `true`; treat a missing field as `false`.
- [ ] Show plan code `unlimited` ("Unlimited") instead of `master`, and handle `409 NO_LIMITS` instead of `MASTER_ACCOUNT`.
- [ ] Keep anything only masters see (the platform statistics page) out of the bundle every user downloads, for example in a chunk loaded only when `account.limits.master` is `true`.

---

## 11. Debug mode: withdrawn

**Don't build this.** `GET` and `PUT /master/debug` are removed (section 13). Debug mode is now switched only from the admin dashboard, with an admin API key (`/admin/debug`, [admin-dashboard-api.md](admin-dashboard-api.md) section 10). If a switch was already built in the CipSeq dashboard, remove it.

---

## 12. Rotation recommended after a revocation

Revoking never rotates the group's key, so a device that saved the key could still open data encrypted under it until the project admin rotates. Until now only a lost device asked the project admin to rotate. Now every revocation of a device that had the group's key does too, with the same `KEY_ROTATION_RECOMMENDED` notification (section 4.1):

- a member removed from a group or from the project (every group they were in);
- a member leaving a group;
- a device revoked from a group, from the project, or everywhere by its owner;
- a device deleted by its owner.

Who gets it, how it goes away and how it's dismissed are unchanged: only the project admin, until the group's key is rotated past `keyVersion` or the admin dismisses it with `POST /cipseq/projects/:projectId/groups/:groupId/rotation-recommendations/:deviceId/dismiss` (`204`, also when already dismissed). A device that never received the group's key (still waiting for approval) raises nothing. A later revocation of the same device in the same group raises it again, even after a dismissal.

There is one notification per group and device. Removing a member with three devices that had the key gives three, one per device.

### New field: `rotationReason`

| Value            | Meaning                                                              |
| ---------------- | -------------------------------------------------------------------- |
| `DEVICE_LOST`    | Its owner deleted it as lost or stolen (as before)                   |
| `DEVICE_REVOKED` | Revoked from the group, from the project, or everywhere by its owner |
| `DEVICE_DELETED` | Its owner deleted it (not as lost)                                   |
| `MEMBER_REMOVED` | Its user was removed from the group or the project                   |
| `MEMBER_LEFT`    | Its user left the group                                              |

`createdAt` is when it happened (for `DEVICE_LOST`, when it was reported lost). When a lost device was also revoked, the notification shows `DEVICE_LOST`.

---

## 13. Master accounts hidden from users ⚠️ BREAKING

Merged in #61. Regular users can no longer tell from the API that master accounts exist, and the CipSeq dashboard has only one master route left.

### 13.1 Removed routes

| Route                                                                                         | Instead                                                       |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `GET`, `PUT /master/debug`                                                                    | The admin dashboard (`/admin/debug`). Section 11 is withdrawn |
| `GET /master/users/:userId`                                                                   | The admin dashboard (`/admin/users/:userId`)                  |
| `POST /master/admin-keys`, `POST /master/admin-keys/list`, `DELETE /master/admin-keys/:keyId` | Managed on the server only (`npm run admin-keys`)             |

They answer `404` to everyone, masters included. `GET /master/metrics` stays, for masters only, unchanged.

### 13.2 `account.limits` in `GET /workspace`, and `GET /dashboard/billing`

| Field                   | Before                          | Now                                                                            |
| ----------------------- | ------------------------------- | ------------------------------------------------------------------------------ |
| `account.limits.master` | Always there: `true` or `false` | Only there for an account with no limits, as `true`. Missing for everyone else |
| `plan.code` (no limits) | `master`                        | `unlimited`                                                                    |
| `plan.name` (no limits) | `Master`                        | `Unlimited`                                                                    |

`plan` is the one in `account.limits.plan` and in `GET /dashboard/billing`. Every other user sees exactly what they saw before, without `master: false`. Read a missing `master` as `false`.

### 13.3 Subscribing with no limits

`POST /dashboard/billing/subscriptions` answers `409` with `code: "NO_LIMITS"` instead of `MASTER_ACCOUNT` for an account with no limits. The message is `"Your account has no limits and needs no subscription"`.

### 13.4 What the frontend should check

Nothing a regular user downloads should name masters: the gateway no longer does. In particular, code and routes for the platform statistics page (`GET /master/metrics`) are best loaded only when `account.limits.master` is `true`, rather than shipped to everyone.
