import {
  Controller,
  Get,
  Header,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { OPEN_DEVICE_STATUSES } from '../cipseq/devices.dto.js';
import { isEnvelopeJobRunning } from '../cipseq/envelope-jobs.js';
import {
  currentGdekVersion,
  GROUP_FIELDS,
  toGroupResponse,
} from '../cipseq/group-access.js';
import {
  INVITATION_FIELDS,
  OPEN_INVITATION_STATUSES,
  toInvitationResponse,
} from '../cipseq/invitations.controller.js';
import { ownPlanLimits, planLimitsFor } from '../cipseq/plan-limits.js';
import {
  PROJECT_FIELDS,
  projectsOf,
  toProjectResponse,
} from '../cipseq/project-access.js';
import {
  loadAccountType,
  toAccountTypeSummary,
} from '../dashboard/account-type.js';
import { toProfileResponse } from '../dashboard/profile.dto.js';
import { databaseUnavailableReason } from '../lib/database-pool.js';
import {
  DEFAULT_SETTINGS,
  SETTINGS_FIELDS,
} from '../dashboard/settings.dto.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { prisma } from '../lib/prisma.js';
import { TermsExempt } from '../terms/terms-exempt.decorator.js';
import { pendingTerms, type TermsStatus } from '../terms/terms.js';
import {
  type DeviceCertificateState,
  type RotationReasonValue,
  WorkspaceNotification,
  WorkspaceResponse,
} from './workspace.dto.js';

const logger = new Logger('Workspace');

interface RotationRecommendation {
  deviceId: string;
  groupId: string;
  keyVersion: number;
  reason: RotationReasonValue;
  createdAt: Date;
  device: DeviceSummary;
  group: { name: string; projectId: string };
}

interface DeviceSummary {
  name: string | null;
  os: NonNullable<WorkspaceNotification['deviceOs']> | null;
  userId: string;
  lostAt: Date | null;
}

// What GET /workspace counts against the plan, from rows it loads anyway.
interface LoadedUsage {
  projects: number;
  devices: number;
}

function certificateState(certificate: {
  notAfter: Date;
  supersededAt: Date | null;
  revokedAt: Date | null;
}): DeviceCertificateState {
  if (certificate.revokedAt) {
    return 'REVOKED';
  }
  if (certificate.notAfter.getTime() <= Date.now()) {
    return 'EXPIRED';
  }
  return certificate.supersededAt ? 'SUPERSEDED' : 'ACTIVE';
}

// reviewedAt is set by an approval or a rejection. A REVOKED row has it only
// if it was approved before, since revoking a pending row doesn't review it.
function approvedAt(status: string, reviewedAt: Date | null): Date | null {
  return status === 'APPROVED' || status === 'REVOKED' ? reviewedAt : null;
}

// Everything the signed-in user is a part of. Scoped in the queries themselves,
// so rows the user can't see never leave the database.
//
// Prisma runs a query of its own for each selected relation, even when no row
// needs it. So the rows that are often missing (notices, invitations, devices)
// are selected with ids only, and their devices and groups are looked up below,
// once each and only if they aren't loaded already.
async function loadCipSeq(user: AuthUser): Promise<
  Pick<WorkspaceResponse, 'projects' | 'devices' | 'notifications'> & {
    used: LoadedUsage;
  }
> {
  // The admin also sees their archived projects and groups, to un-archive or
  // delete them. Members never see archived ones.
  const projects = await cipseqPrisma.project.findMany({
    where: {
      OR: [projectsOf(user.id), { adminUserId: user.id, deletedAt: null }],
    },
    orderBy: { createdAt: 'desc' },
    select: PROJECT_FIELDS,
  });

  const adminProjectIds = projects
    .filter((project) => project.adminUserId === user.id)
    .map((project) => project.id);
  const groups =
    projects.length === 0
      ? []
      : await cipseqPrisma.group.findMany({
          where: {
            deletedAt: null,
            projectId: { in: projects.map((project) => project.id) },
            OR: [
              { projectId: { in: adminProjectIds } },
              { archivedAt: null, members: { some: { userId: user.id } } },
            ],
          },
          orderBy: { createdAt: 'desc' },
          select: {
            ...GROUP_FIELDS,
            // Only a rotation updates the row, so this is when the version was created.
            keys: { select: { currentGdekVersion: true, updatedAt: true } },
            envelopeJob: {
              select: {
                kind: true,
                gdekVersion: true,
                status: true,
                failureReason: true,
                envelopeCount: true,
                startedAt: true,
                lastActiveAt: true,
                finishedAt: true,
                dismissedAt: true,
              },
            },
            members: {
              orderBy: { createdAt: 'asc' },
              select: { userId: true, role: true, createdAt: true },
            },
          },
        });

  const projectsById = new Map(projects.map((found) => [found.id, found]));
  const isProjectAdmin = (projectId: string) =>
    projectsById.get(projectId)?.adminUserId === user.id;
  // Nothing archived raises notifications or shows open invitations and devices.
  const isLive = (group: { archivedAt: Date | null; projectId: string }) =>
    !group.archivedAt && !projectsById.get(group.projectId)?.archivedAt;

  // Only the project admin and acting admins see what's open in a group.
  const managedGroupIds = groups
    .filter(
      (group) =>
        isLive(group) &&
        (isProjectAdmin(group.projectId) ||
          group.members.some(
            ({ userId, role }) => userId === user.id && role === 'ACTING_ADMIN',
          )),
    )
    .map((group) => group.id);

  const [
    openInvitations,
    received,
    groupDevices,
    latestEnvelopes,
    ownDevices,
    certificateNotices,
    refusalNotices,
    rotationCandidates,
    revocationCandidates,
  ] = await Promise.all([
    managedGroupIds.length === 0
      ? []
      : cipseqPrisma.groupInvitation.findMany({
          where: {
            groupId: { in: managedGroupIds },
            status: { in: [...OPEN_INVITATION_STATUSES] },
          },
          orderBy: { createdAt: 'desc' },
          select: INVITATION_FIELDS,
        }),
    // By email, because the invitee may not be in the project yet.
    cipseqPrisma.groupInvitation.findMany({
      where: {
        inviteeEmail: user.email.toLowerCase(),
        status: 'PENDING_ACCEPTANCE',
        group: { archivedAt: null, project: { archivedAt: null } },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        invitedByUserId: true,
        createdAt: true,
        groupId: true,
      },
    }),
    managedGroupIds.length === 0
      ? []
      : cipseqPrisma.groupDevice.findMany({
          where: {
            groupId: { in: managedGroupIds },
            status: { in: [...OPEN_DEVICE_STATUSES] },
            device: { status: 'ACTIVE' },
          },
          orderBy: { createdAt: 'asc' },
          select: {
            groupId: true,
            status: true,
            createdAt: true,
            reviewedAt: true,
            deviceId: true,
          },
        }),
    managedGroupIds.length === 0
      ? []
      : cipseqPrisma.deviceEnvelope.groupBy({
          by: ['groupId', 'deviceId'],
          where: { groupId: { in: managedGroupIds }, deletedAt: null },
          _max: { envelopeVersion: true },
        }),
    cipseqPrisma.device.findMany({
      where: { userId: user.id, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        os: true,
        status: true,
        createdAt: true,
        revokedAt: true,
        lostAt: true,
      },
    }),
    // Not tied to UserSettings.securityAlerts: this is how an owner finds out that
    // a stolen session enrolled a certificate, so it can't be turned off.
    cipseqPrisma.deviceCertificateNotice.findMany({
      where: { userId: user.id, dismissedAt: null },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        kind: true,
        deviceId: true,
        serialNumber: true,
        createdAt: true,
      },
    }),
    // Not tied to UserSettings.securityAlerts either. Nothing for archived groups.
    cipseqPrisma.accessRefusalNotice.findMany({
      where: {
        recipientUserId: user.id,
        dismissedAt: null,
        OR: [
          { groupId: null },
          { group: { archivedAt: null, project: { archivedAt: null } } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        reason: true,
        deviceId: true,
        groupId: true,
        attemptCount: true,
        createdAt: true,
        lastAttemptAt: true,
      },
    }),
    // Narrowed to groups whose key is still the lost device's below.
    adminProjectIds.length === 0
      ? []
      : cipseqPrisma.deviceFormerGroup.findMany({
          where: {
            keyVersion: { not: null },
            rotationDismissedAt: null,
            device: { lostAt: { not: null } },
            group: {
              projectId: { in: adminProjectIds },
              archivedAt: null,
              project: { archivedAt: null },
            },
          },
          select: {
            deviceId: true,
            groupId: true,
            keyVersion: true,
          },
        }),
    // A device that had the key lost its access (src/cipseq/revocations.ts).
    // Narrowed below like the lost devices.
    adminProjectIds.length === 0
      ? []
      : cipseqPrisma.keyRotationRecommendation.findMany({
          where: {
            projectId: { in: adminProjectIds },
            dismissedAt: null,
            group: { archivedAt: null, project: { archivedAt: null } },
          },
          select: {
            deviceId: true,
            groupId: true,
            keyVersion: true,
            reason: true,
            createdAt: true,
          },
        }),
  ]);

  const ownDeviceIds = ownDevices.map(({ id }) => id);
  const devicesById = new Map<string, DeviceSummary>(
    ownDevices.map(({ id, name, os, lostAt }) => [
      id,
      { name, os, userId: user.id, lostAt },
    ]),
  );
  const otherDeviceIds = [
    ...new Set(
      [
        ...groupDevices,
        ...refusalNotices,
        ...rotationCandidates,
        ...revocationCandidates,
      ].map(({ deviceId }) => deviceId),
    ),
  ].filter((id) => !devicesById.has(id));
  const [ownDeviceGroups, ownCertificates, otherDevices] = await Promise.all([
    ownDeviceIds.length === 0
      ? []
      : cipseqPrisma.groupDevice.findMany({
          where: {
            deviceId: { in: ownDeviceIds },
            group: { archivedAt: null, project: { archivedAt: null } },
          },
          // Newest first: a group's earlier rows are history.
          orderBy: { createdAt: 'desc' },
          select: {
            deviceId: true,
            groupId: true,
            status: true,
            reviewedAt: true,
            revokedAt: true,
          },
        }),
    ownDeviceIds.length === 0
      ? []
      : cipseqPrisma.deviceCertificate.findMany({
          where: { deviceId: { in: ownDeviceIds } },
          // Newest first: the latest certificate is the one that counts.
          orderBy: { createdAt: 'desc' },
          select: {
            deviceId: true,
            serialNumber: true,
            notAfter: true,
            supersededAt: true,
            revokedAt: true,
          },
        }),
    otherDeviceIds.length === 0
      ? []
      : cipseqPrisma.device.findMany({
          where: { id: { in: otherDeviceIds } },
          select: {
            id: true,
            name: true,
            os: true,
            userId: true,
            lostAt: true,
          },
        }),
  ]);
  for (const { id, ...device } of otherDevices) {
    devicesById.set(id, device);
  }

  // One per group and device, while the group's key is still one the device
  // had. A lost device's own recommendation wins over its revocation's. Every
  // candidate is in a live group of the user's own projects, so in `groups`.
  const loadedGroups = new Map(groups.map((group) => [group.id, group]));
  const rotationsByKey = new Map<string, RotationRecommendation>();
  const recommend = (
    row: { groupId: string; deviceId: string; keyVersion: number | null },
    why: (
      device: DeviceSummary,
    ) => Pick<RotationRecommendation, 'reason' | 'createdAt'> | null,
  ) => {
    const { groupId, deviceId, keyVersion } = row;
    const group = loadedGroups.get(groupId);
    const device = devicesById.get(deviceId);
    const reason = device && why(device);
    if (
      group?.keys &&
      reason &&
      keyVersion !== null &&
      group.keys.currentGdekVersion <= keyVersion
    ) {
      rotationsByKey.set(`${groupId}:${deviceId}`, {
        groupId,
        deviceId,
        keyVersion,
        device,
        group,
        ...reason,
      });
    }
  };
  for (const row of revocationCandidates) {
    recommend(row, () => ({ reason: row.reason, createdAt: row.createdAt }));
  }
  for (const row of rotationCandidates) {
    recommend(row, ({ lostAt }) =>
      lostAt ? { reason: 'DEVICE_LOST', createdAt: lostAt } : null,
    );
  }
  const rotations = [...rotationsByKey.values()];

  const latestByDevice = new Map(
    latestEnvelopes.map((envelope) => [
      `${envelope.groupId}:${envelope.deviceId}`,
      envelope._max.envelopeVersion,
    ]),
  );
  const latestEnvelopeVersion = (groupId: string, deviceId: string) =>
    latestByDevice.get(`${groupId}:${deviceId}`) ?? null;

  // The auth database is separate, so names and emails can't be joined.
  const userIds = [
    ...new Set([
      ...groups.flatMap((group) => group.members.map(({ userId }) => userId)),
      ...openInvitations.map(({ invitedByUserId }) => invitedByUserId),
      ...received.map(({ invitedByUserId }) => invitedByUserId),
      ...[...groupDevices, ...refusalNotices].flatMap(
        ({ deviceId }) => devicesById.get(deviceId)?.userId ?? [],
      ),
      ...rotations.map(({ device }) => device.userId),
    ]),
  ];
  // Groups the user isn't in (any more), or not yet.
  const otherGroupIds = [
    ...new Set(
      [...received, ...refusalNotices, ...ownDeviceGroups].flatMap(
        ({ groupId }) =>
          groupId === null || loadedGroups.has(groupId) ? [] : [groupId],
      ),
    ),
  ];
  const [users, otherGroups] = await Promise.all([
    userIds.length === 0
      ? []
      : prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true, email: true, image: true },
        }),
    otherGroupIds.length === 0
      ? []
      : cipseqPrisma.group.findMany({
          where: { id: { in: otherGroupIds } },
          select: {
            id: true,
            name: true,
            project: { select: { id: true, name: true } },
          },
        }),
  ]);
  const groupNames = new Map(
    otherGroups.map(({ id, name, project }) => [
      id,
      { name, projectId: project.id, projectName: project.name },
    ]),
  );
  for (const { id, name, projectId } of groups) {
    const projectName = projectsById.get(projectId)?.name ?? '';
    groupNames.set(id, { name, projectId, projectName });
  }
  const usersById = new Map(users.map((found) => [found.id, found]));
  const nameOf = (userId: string) => usersById.get(userId)?.name ?? null;

  const notifications: WorkspaceNotification[] = received.flatMap(
    (invitation) => {
      const group = groupNames.get(invitation.groupId);
      if (!group) {
        return [];
      }
      return {
        type: 'INVITATION_RECEIVED',
        id: invitation.id,
        projectId: group.projectId,
        projectName: group.projectName,
        groupId: invitation.groupId,
        groupName: group.name,
        invitedByName: nameOf(invitation.invitedByUserId),
        createdAt: invitation.createdAt,
      };
    },
  );

  const responseProjects = projects.map((project) =>
    Object.assign(toProjectResponse(project, user.id), {
      groups: groups
        .filter((group) => group.projectId === project.id)
        .map((group) => {
          const own = group.members.find(({ userId }) => userId === user.id);
          const role =
            project.adminUserId === user.id ? 'ADMIN' : (own?.role ?? 'MEMBER');
          const invitations = openInvitations.filter(
            ({ groupId }) => groupId === group.id,
          );
          const devices = groupDevices.filter(
            ({ groupId }) => groupId === group.id,
          );

          if (project.adminUserId === user.id && isLive(group)) {
            const where = {
              projectId: project.id,
              projectName: project.name,
              groupId: group.id,
              groupName: group.name,
            };
            for (const invitation of invitations) {
              if (invitation.status === 'PENDING_APPROVAL') {
                notifications.push({
                  type: 'INVITATION_APPROVAL',
                  id: invitation.id,
                  ...where,
                  inviteeEmail: invitation.inviteeEmail,
                  invitedByName: nameOf(invitation.invitedByUserId),
                  createdAt: invitation.createdAt,
                });
              }
            }
            const missing = devices.filter(
              ({ status, deviceId }) =>
                status === 'APPROVED' &&
                (latestEnvelopeVersion(group.id, deviceId) ?? 0) <
                  currentGdekVersion(group),
            );
            const job = group.envelopeJob;
            if (missing.length > 0 && job && isEnvelopeJobRunning(job)) {
              notifications.push({
                type: 'ENVELOPES_IN_PROGRESS',
                id: group.id,
                ...where,
                jobKind: job.kind,
                missingCount: missing.length,
                createdAt: job.startedAt,
              });
            } else if (missing.length > 0) {
              // A device's envelope went missing at the rotation, or at its
              // approval if that came later.
              const keysUpdatedAt = group.keys?.updatedAt.getTime() ?? 0;
              const missingSince = missing.map(({ reviewedAt }) =>
                Math.max(keysUpdatedAt, reviewedAt?.getTime() ?? 0),
              );
              // Without a row for this version, the job never got to record itself.
              const current =
                job?.gdekVersion === currentGdekVersion(group) ? job : null;
              notifications.push({
                type: 'ENVELOPES_MISSING',
                id: group.id,
                ...where,
                ...(current && { jobKind: current.kind }),
                failureReason: current?.failureReason ?? 'INTERRUPTED',
                missingCount: missing.length,
                createdAt: new Date(Math.min(...missingSince)),
              });
            } else if (
              job?.status === 'COMPLETED' &&
              job.finishedAt &&
              !job.dismissedAt
            ) {
              // Stays until the project admin dismisses it.
              notifications.push({
                type: 'ENVELOPES_COMPLETED',
                id: group.id,
                ...where,
                jobKind: job.kind,
                envelopeCount: job.envelopeCount,
                createdAt: job.finishedAt,
              });
            }
          }

          return Object.assign(toGroupResponse(group, role), {
            members: group.members.map((member) => ({
              ...member,
              name: usersById.get(member.userId)?.name ?? null,
              email: usersById.get(member.userId)?.email ?? null,
              image: usersById.get(member.userId)?.image ?? null,
            })),
            pendingInvitations: invitations.map((invitation) =>
              toInvitationResponse(invitation, project.id),
            ),
            devices: devices.flatMap(({ deviceId, status, reviewedAt }) => {
              const device = devicesById.get(deviceId);
              return device
                ? [
                    {
                      deviceId,
                      name: device.name,
                      os: device.os,
                      userId: device.userId,
                      status,
                      approvedAt: approvedAt(status, reviewedAt),
                      latestEnvelopeVersion: latestEnvelopeVersion(
                        group.id,
                        deviceId,
                      ),
                    },
                  ]
                : [];
            }),
          });
        }),
    }),
  );

  // One request per device and project, however many groups it's waiting for.
  for (const project of projects) {
    if (project.adminUserId !== user.id) {
      continue;
    }
    const waiting = new Map<string, typeof groupDevices>();
    for (const row of groupDevices) {
      const inProject = groups.some(
        ({ id, projectId }) => id === row.groupId && projectId === project.id,
      );
      if (inProject && row.status === 'PENDING_APPROVAL') {
        waiting.set(row.deviceId, [...(waiting.get(row.deviceId) ?? []), row]);
      }
    }
    for (const [deviceId, rows] of waiting) {
      const first = rows[0];
      const device = devicesById.get(deviceId);
      if (first && device) {
        notifications.push({
          type: 'DEVICE_APPROVAL',
          id: deviceId,
          projectId: project.id,
          projectName: project.name,
          deviceId,
          deviceName: device.name,
          deviceUserName: nameOf(device.userId),
          groups: rows.flatMap(({ groupId }) => {
            const group = groups.find(({ id }) => id === groupId);
            return group ? [{ id: group.id, name: group.name }] : [];
          }),
          createdAt: first.createdAt,
        });
      }
    }
  }

  for (const notice of certificateNotices) {
    notifications.push({
      type: 'DEVICE_CERTIFICATE_ISSUED',
      id: notice.id,
      deviceId: notice.deviceId,
      deviceName:
        ownDevices.find(({ id }) => id === notice.deviceId)?.name ?? null,
      certificateOperation: notice.kind,
      serialNumber: notice.serialNumber,
      createdAt: notice.createdAt,
    });
  }

  // A lost-device report no attempt has followed yet is DEVICE_LOST; once one
  // has, it counts attempts like any other refusal.
  for (const notice of refusalNotices) {
    const device = devicesById.get(notice.deviceId);
    const group = notice.groupId ? groupNames.get(notice.groupId) : undefined;
    if (!device) {
      continue;
    }
    notifications.push({
      type: notice.attemptCount === 0 ? 'DEVICE_LOST' : 'ACCESS_REFUSED',
      id: notice.id,
      refusalReason: notice.reason,
      deviceId: notice.deviceId,
      deviceName: device.name,
      deviceOs: device.os,
      deviceUserName: nameOf(device.userId),
      ...(notice.groupId &&
        group && {
          projectId: group.projectId,
          projectName: group.projectName,
          groupId: notice.groupId,
          groupName: group.name,
        }),
      ...(notice.attemptCount > 0 && {
        attemptCount: notice.attemptCount,
        ...(notice.lastAttemptAt && { lastAttemptAt: notice.lastAttemptAt }),
      }),
      createdAt: notice.createdAt,
    });
  }

  for (const rotation of rotations) {
    const project = projectsById.get(rotation.group.projectId);
    if (!project) {
      continue;
    }
    notifications.push({
      type: 'KEY_ROTATION_RECOMMENDED',
      id: rotation.deviceId,
      projectId: project.id,
      projectName: project.name,
      groupId: rotation.groupId,
      groupName: rotation.group.name,
      deviceId: rotation.deviceId,
      deviceName: rotation.device.name,
      deviceOs: rotation.device.os,
      deviceUserName: nameOf(rotation.device.userId),
      keyVersion: rotation.keyVersion,
      rotationReason: rotation.reason,
      createdAt: rotation.createdAt,
    });
  }

  // A closed row stays as history, so only each group's newest row counts.
  const devices = ownDevices.map((device) => {
    const seen = new Set<string>();
    const certificate = ownCertificates.find(
      ({ deviceId }) => deviceId === device.id,
    );
    return {
      id: device.id,
      name: device.name,
      os: device.os,
      status: device.status,
      createdAt: device.createdAt,
      revokedAt: device.revokedAt,
      certificate: certificate
        ? {
            serialNumber: certificate.serialNumber,
            notAfter: certificate.notAfter,
            state: certificateState(certificate),
          }
        : null,
      groups: ownDeviceGroups.flatMap((row) => {
        const group = groupNames.get(row.groupId);
        if (row.deviceId !== device.id || seen.has(row.groupId) || !group) {
          return [];
        }
        seen.add(row.groupId);
        return [
          {
            projectId: group.projectId,
            groupId: row.groupId,
            groupName: group.name,
            status: row.status,
            approvedAt: approvedAt(row.status, row.reviewedAt),
            revokedAt: row.revokedAt,
          },
        ];
      }),
    };
  });

  notifications.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return {
    projects: responseProjects,
    devices,
    notifications,
    // The same rows countProjects() and countDevices() count (plan-limits.ts).
    used: {
      projects: projects.filter(
        ({ adminUserId, archivedAt }) => adminUserId === user.id && !archivedAt,
      ).length,
      devices: ownDevices.filter(({ status }) => status === 'ACTIVE').length,
    },
  };
}

// The newest notifications come first, as in loadCipSeq().
function withTermsNotice(
  notifications: WorkspaceNotification[],
  pending: TermsStatus | null,
): WorkspaceNotification[] {
  if (!pending) {
    return notifications;
  }
  const notice: WorkspaceNotification = {
    type: 'TERMS_ACCEPTANCE_REQUIRED',
    id: pending.terms.id,
    termsVersion: pending.terms.version,
    acceptBy: pending.acceptBy,
    createdAt: pending.terms.publishedAt,
  };
  return [...notifications, notice].sort(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
  );
}

@ApiTags('workspace')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'No valid session' })
// Still served once the terms are overdue, so the frontend can ask for them.
@TermsExempt()
@Controller('workspace')
export class WorkspaceController {
  // One read for sign-in and page load. It is all or nothing, so a client never
  // shows a partial workspace as if it were complete.
  @ApiOperation({
    summary: 'Get everything the signed-in user is a part of',
  })
  @ApiOkResponse({ type: WorkspaceResponse })
  @ApiServiceUnavailableResponse({ description: 'A database is unavailable' })
  @Header('Cache-Control', 'no-store')
  @Get()
  async get(@CurrentUser() user: AuthUser): Promise<WorkspaceResponse> {
    try {
      const loading = loadCipSeq(user);
      const [settings, account, limits, loaded, terms] = await Promise.all([
        prisma.userSettings.findUnique({
          where: { userId: user.id },
          select: SETTINGS_FIELDS,
        }),
        loadAccountType(user.id),
        planLimitsFor(user, new Date(), async () => (await loading).used),
        loading,
        pendingTerms(user),
      ]);
      const { used: _used, ...cipseq } = loaded;
      return {
        profile: toProfileResponse(user),
        settings: settings ?? DEFAULT_SETTINGS,
        account: {
          ...toAccountTypeSummary(account),
          limits: ownPlanLimits(limits),
        },
        ...cipseq,
        notifications: withTermsNotice(cipseq.notifications, terms),
      };
    } catch (error) {
      if (databaseUnavailableReason(error)) {
        // Answered 503 by DatabaseUnavailableFilter, with a throttled log line.
        throw error;
      }
      logger.error(
        `Could not load the workspace: ${error instanceof Error ? error.name : 'unknown error'}`,
      );
      throw new ServiceUnavailableException(
        'Unavailable. Please try again shortly.',
      );
    }
  }
}
