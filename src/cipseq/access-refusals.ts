import { Logger } from '@nestjs/common';
import { accessAlertEmail } from '../auth/emails.js';
import type { DevicePeer } from '../engine/device-peer.js';
import type {
  AccessRefusalReason,
  CryptoOperation,
} from '../generated/cipseq/enums.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { mailer } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import { countInWindow } from '../lib/rate-limit.js';
import { auditEvent } from './audit.js';
import { type CipSeqTransaction, lockDevice } from './device-lock.js';

// Refused access attempts by devices CipSeQ knows: a device asking for a group it
// isn't approved for, and a revoked, deleted or lost device used again. Each is
// recorded (accessRefusal), audited, and raises a notice for the people who
// should know, shown until dismissed, with at most one email an hour per
// recipient, device and group. Devices outside CipSeQ never reach the gateway,
// so there's nothing to record for them.
//
// Every write here runs under the device's lock, so a device's notices are never
// written twice at once. Never log the itemHash or anything else the engine sent.

const logger = new Logger('AccessRefusals');

// A removed device's engine retries; one record a minute is enough.
export const REMOVED_DEVICE_RECORD_SECONDS = 60;
export const ALERT_EMAIL_WINDOW_SECONDS = 60 * 60;

export interface AccessAlert {
  recipientUserId: string;
  reason: AccessRefusalReason;
  deviceId: string;
  // Null on the owner's alert about their own removed device.
  groupId: string | null;
  // False for the lost-device report, which comes before any attempt.
  attempt: boolean;
  // Only for NOT_APPROVED_FOR_GROUP.
  operation?: CryptoOperation;
  at: Date;
}

export interface FormerGroup {
  groupId: string;
  projectId: string;
  // The newest key version the device had an envelope for, or null.
  keyVersion: number | null;
}

// The groups the device has been approved for: still approved, or revoked after
// an approval (a revoked request never had one). Deleted groups are left out.
export async function approvedGroupsOf(
  tx: CipSeqTransaction,
  deviceId: string,
): Promise<FormerGroup[]> {
  const [rows, versions] = await Promise.all([
    tx.groupDevice.findMany({
      where: {
        deviceId,
        OR: [
          { status: 'APPROVED' },
          { status: 'REVOKED', reviewedAt: { not: null } },
        ],
        group: { deletedAt: null },
      },
      select: { groupId: true, group: { select: { projectId: true } } },
    }),
    // Soft-deleted envelopes count: the device had the key all the same.
    tx.deviceEnvelope.groupBy({
      by: ['groupId'],
      where: { deviceId },
      _max: { envelopeVersion: true },
    }),
  ]);
  const keyVersions = new Map(
    versions.map((row) => [row.groupId, row._max.envelopeVersion]),
  );
  const groups = new Map<string, FormerGroup>();
  for (const row of rows) {
    groups.set(row.groupId, {
      groupId: row.groupId,
      projectId: row.group.projectId,
      keyVersion: keyVersions.get(row.groupId) ?? null,
    });
  }
  return [...groups.values()];
}

// Deleting a device removes its approvals, so its groups are saved first.
export async function saveFormerGroups(
  tx: CipSeqTransaction,
  deviceId: string,
): Promise<FormerGroup[]> {
  const groups = await approvedGroupsOf(tx, deviceId);
  if (groups.length > 0) {
    await tx.deviceFormerGroup.createMany({
      data: groups.map((group) => ({ deviceId, ...group })),
      skipDuplicates: true,
    });
  }
  return groups;
}

async function formerGroupsOf(
  tx: CipSeqTransaction,
  device: { id: string; deletedAt: Date | null },
): Promise<FormerGroup[]> {
  if (!device.deletedAt) {
    return approvedGroupsOf(tx, device.id);
  }
  return tx.deviceFormerGroup.findMany({
    where: { deviceId: device.id, group: { deletedAt: null } },
    select: { groupId: true, projectId: true, keyVersion: true },
  });
}

// The project admin and the group's acting admin, per live or archived group.
async function groupAdmins(
  tx: CipSeqTransaction,
  groupIds: string[],
): Promise<Map<string, string[]>> {
  if (groupIds.length === 0) {
    return new Map();
  }
  const groups = await tx.group.findMany({
    where: { id: { in: groupIds }, deletedAt: null },
    select: {
      id: true,
      project: { select: { adminUserId: true } },
      members: { where: { role: 'ACTING_ADMIN' }, select: { userId: true } },
    },
  });
  return new Map(
    groups.map((group) => [
      group.id,
      [
        ...new Set([
          group.project.adminUserId,
          ...group.members.map(({ userId }) => userId),
        ]),
      ],
    ]),
  );
}

// Adds the alert to the recipient's open notice for this device and group, or
// opens one. Called under the device lock.
async function noteAlert(
  tx: CipSeqTransaction,
  alert: AccessAlert,
  projectId: string | null,
): Promise<void> {
  const open = await tx.accessRefusalNotice.findFirst({
    where: {
      recipientUserId: alert.recipientUserId,
      deviceId: alert.deviceId,
      groupId: alert.groupId,
      dismissedAt: null,
    },
    select: { id: true },
  });
  if (open) {
    await tx.accessRefusalNotice.update({
      where: { id: open.id },
      data: {
        reason: alert.reason,
        ...(alert.attempt && {
          attemptCount: { increment: 1 },
          lastAttemptAt: alert.at,
        }),
      },
    });
    return;
  }
  await tx.accessRefusalNotice.create({
    data: {
      recipientUserId: alert.recipientUserId,
      reason: alert.reason,
      deviceId: alert.deviceId,
      groupId: alert.groupId,
      projectId,
      attemptCount: alert.attempt ? 1 : 0,
      lastAttemptAt: alert.attempt ? alert.at : null,
      createdAt: alert.at,
    },
  });
}

export interface GroupRefusal {
  userId: string;
  deviceId: string;
  groupId: string;
  projectId: string;
  operation: CryptoOperation;
  itemHash?: string;
  certificateSerial: string;
}

// A device asked for the key of a live group it isn't approved for. Inside the
// delivery's transaction, which returns its refusal so this commits.
export async function recordGroupRefusal(
  tx: CipSeqTransaction,
  refusal: GroupRefusal,
): Promise<AccessAlert[]> {
  const at = new Date();
  const reason = 'NOT_APPROVED_FOR_GROUP';
  await tx.accessRefusal.create({
    data: {
      reason,
      userId: refusal.userId,
      deviceId: refusal.deviceId,
      groupId: refusal.groupId,
      projectId: refusal.projectId,
      operation: refusal.operation,
      itemHash: refusal.itemHash ?? null,
      certificateSerial: refusal.certificateSerial,
      createdAt: at,
    },
  });
  // No itemHash in the audit row: it's a tracking id for the item.
  await auditEvent(
    refusal.userId,
    'device.access_refused',
    refusal.projectId,
    {
      deviceId: refusal.deviceId,
      groupId: refusal.groupId,
      reason,
      operation: refusal.operation,
    },
    tx,
  );

  const admins =
    (await groupAdmins(tx, [refusal.groupId])).get(refusal.groupId) ?? [];
  const alerts = admins.map((recipientUserId): AccessAlert => ({
    recipientUserId,
    reason,
    deviceId: refusal.deviceId,
    groupId: refusal.groupId,
    attempt: true,
    operation: refusal.operation,
    at,
  }));
  for (const alert of alerts) {
    await noteAlert(tx, alert, refusal.projectId);
  }
  return alerts;
}

interface RemovedDevice {
  id: string;
  userId: string;
  lostAt: Date | null;
  deletedAt: Date | null;
}

// The owner, and the admins of each group the device was in. The owner's own
// notice covers any group they admin.
async function removedDeviceAlerts(
  tx: CipSeqTransaction,
  device: RemovedDevice,
  groups: FormerGroup[],
  reason: AccessRefusalReason,
  attempt: boolean,
  at: Date,
): Promise<{ alert: AccessAlert; projectId: string | null }[]> {
  const admins = await groupAdmins(
    tx,
    groups.map(({ groupId }) => groupId),
  );
  const alerts: { alert: AccessAlert; projectId: string | null }[] = [];
  if (attempt) {
    alerts.push({
      alert: {
        recipientUserId: device.userId,
        reason,
        deviceId: device.id,
        groupId: null,
        attempt,
        at,
      },
      projectId: null,
    });
  }
  for (const group of groups) {
    for (const recipientUserId of admins.get(group.groupId) ?? []) {
      if (recipientUserId !== device.userId) {
        alerts.push({
          alert: {
            recipientUserId,
            reason,
            deviceId: device.id,
            groupId: group.groupId,
            attempt,
            at,
          },
          projectId: group.projectId,
        });
      }
    }
  }
  for (const { alert, projectId } of alerts) {
    await noteAlert(tx, alert, projectId);
  }
  return alerts;
}

// A revoked, deleted or lost device was used again: its certificate is still on
// it. One row per group it was in, so each group's refusal list shows it.
export async function recordRemovedDeviceRefusal(
  tx: CipSeqTransaction,
  device: RemovedDevice,
  certificateSerial: string,
): Promise<AccessAlert[]> {
  const at = new Date();
  const reason = device.lostAt ? 'DEVICE_LOST' : 'DEVICE_REMOVED';
  const groups = await formerGroupsOf(tx, device);
  const row = {
    reason,
    userId: device.userId,
    deviceId: device.id,
    certificateSerial,
    createdAt: at,
  } as const;
  await tx.accessRefusal.createMany({
    data:
      groups.length === 0
        ? [row]
        : groups.map(({ groupId, projectId }) => ({
            ...row,
            groupId,
            projectId,
          })),
  });
  await auditEvent(
    device.userId,
    'device.access_refused',
    null,
    {
      deviceId: device.id,
      groupIds: groups.map(({ groupId }) => groupId),
      reason,
    },
    tx,
  );
  const alerts = await removedDeviceAlerts(
    tx,
    device,
    groups,
    reason,
    true,
    at,
  );
  return alerts.map(({ alert }) => alert);
}

// The owner deleted the device as lost or stolen: the admins of every group it
// was in hear at once, before anyone tries to use it. Inside the delete's
// transaction, after saveFormerGroups.
export async function recordDeviceLost(
  tx: CipSeqTransaction,
  device: { id: string; userId: string },
  groups: FormerGroup[],
  at: Date,
): Promise<AccessAlert[]> {
  const alerts = await removedDeviceAlerts(
    tx,
    { ...device, lostAt: at, deletedAt: at },
    groups,
    'DEVICE_LOST',
    false,
    at,
  );
  return alerts.map(({ alert }) => alert);
}

// Called on the engine listener for a refused request (engine-app.ts), whatever
// refused it: the session guard answers 401 before the certificate is looked at,
// and a stolen device's session has usually ended. Identity comes from the TLS
// socket only. Never throws into the request.
export async function noteRemovedDeviceAttempt(
  peer: DevicePeer,
): Promise<void> {
  const certificate = await cipseqPrisma.deviceCertificate.findUnique({
    where: { serialNumber: peer.serial },
    select: {
      deviceId: true,
      publicKeySha256: true,
      device: { select: { status: true } },
    },
  });
  if (
    !certificate ||
    certificate.deviceId !== peer.deviceId ||
    certificate.publicKeySha256 !== peer.publicKeySha256 ||
    certificate.device.status === 'ACTIVE'
  ) {
    return;
  }
  const count = await countInWindow(
    `refusal:device-removed:${peer.deviceId}`,
    REMOVED_DEVICE_RECORD_SECONDS,
  );
  if (count !== 1) {
    return;
  }

  const alerts = await cipseqPrisma.$transaction(async (tx) => {
    await lockDevice(tx, peer.deviceId);
    const device = await tx.device.findUnique({
      where: { id: peer.deviceId },
      select: {
        id: true,
        userId: true,
        status: true,
        lostAt: true,
        deletedAt: true,
      },
    });
    if (!device || device.status === 'ACTIVE') {
      return [];
    }
    return recordRemovedDeviceRefusal(tx, device, peer.serial);
  });
  sendAccessAlerts(alerts);
}

// After the commit, never awaited by a request. One email per recipient, device
// and group an hour; the notice in the workspace counts every attempt.
export function sendAccessAlerts(alerts: AccessAlert[]): void {
  if (alerts.length === 0) {
    return;
  }
  void emailAlerts(alerts).catch((error: unknown) => {
    logger.error(
      `Could not send access alerts: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
  });
}

async function dueAlerts(alerts: AccessAlert[]): Promise<AccessAlert[]> {
  const due: AccessAlert[] = [];
  for (const alert of alerts) {
    const key = `alert:access-refused:${alert.recipientUserId}:${alert.deviceId}:${alert.groupId ?? 'none'}`;
    try {
      if ((await countInWindow(key, ALERT_EMAIL_WINDOW_SECONDS)) === 1) {
        due.push(alert);
      }
    } catch {
      // Without Redis there's no throttle, so no email: the notice still shows.
      logger.warn('Access alert emails skipped: the rate limit store is down');
      return due;
    }
  }
  return due;
}

async function emailAlerts(alerts: AccessAlert[]): Promise<void> {
  const due = await dueAlerts(alerts);
  if (due.length === 0) {
    return;
  }
  const deviceIds = [...new Set(due.map(({ deviceId }) => deviceId))];
  const groupIds = [
    ...new Set(due.flatMap(({ groupId }) => (groupId ? [groupId] : []))),
  ];
  const [devices, groups] = await Promise.all([
    cipseqPrisma.device.findMany({
      where: { id: { in: deviceIds } },
      select: { id: true, name: true, os: true, userId: true },
    }),
    cipseqPrisma.group.findMany({
      where: { id: { in: groupIds } },
      select: { id: true, name: true, project: { select: { name: true } } },
    }),
  ]);
  const userIds = [
    ...new Set([
      ...due.map(({ recipientUserId }) => recipientUserId),
      ...devices.map(({ userId }) => userId),
    ]),
  ];
  const users = await prisma.user.findMany({
    where: { id: { in: userIds } },
    select: { id: true, name: true, email: true },
  });
  const usersById = new Map(users.map((user) => [user.id, user]));
  const devicesById = new Map(devices.map((device) => [device.id, device]));
  const groupsById = new Map(groups.map((group) => [group.id, group]));

  for (const alert of due) {
    const recipient = usersById.get(alert.recipientUserId);
    const device = devicesById.get(alert.deviceId);
    if (!recipient || !device) {
      continue;
    }
    const group = alert.groupId ? groupsById.get(alert.groupId) : undefined;
    mailer.send(
      accessAlertEmail(recipient, {
        reason: alert.reason,
        attempt: alert.attempt,
        toOwner: alert.recipientUserId === device.userId,
        operation: alert.operation,
        deviceName: device.name,
        deviceOs: device.os,
        deviceUserName: usersById.get(device.userId)?.name ?? null,
        groupName: group?.name ?? null,
        projectName: group?.project.name ?? null,
        at: alert.at,
      }),
      alert.recipientUserId,
    );
  }
}
