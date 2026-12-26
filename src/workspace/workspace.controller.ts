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
  device: {
    name: string | null;
    os: WorkspaceNotification['deviceOs'];
    userId: string;
  };
  group: { name: string; projectId: string };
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
async function loadCipSeq(
  user: AuthUser,
): Promise<Pick<WorkspaceResponse, 'projects' | 'devices' | 'notifications'>> {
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
  const groups = await cipseqPrisma.group.findMany({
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
        group: {
          select: {
            id: true,
            name: true,
            project: { select: { id: true, name: true } },
          },
        },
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
            device: {
              select: { id: true, name: true, os: true, userId: true },
            },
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
        groups: {
          where: { group: { archivedAt: null, project: { archivedAt: null } } },
          // Newest first: a group's earlier rows are history.
          orderBy: { createdAt: 'desc' },
          select: {
            groupId: true,
            status: true,
            reviewedAt: true,
            revokedAt: true,
            group: { select: { name: true, projectId: true } },
          },
        },
        // Newest first: the latest certificate is the one that counts.
        certificates: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            serialNumber: true,
            notAfter: true,
            supersededAt: true,
            revokedAt: true,
          },
        },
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
        device: { select: { name: true, os: true, userId: true } },
        group: {
          select: { name: true, project: { select: { id: true, name: true } } },
        },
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
            device: {
              select: { name: true, os: true, userId: true, lostAt: true },
            },
            group: {
              select: {
                name: true,
                projectId: true,
                keys: { select: { currentGdekVersion: true } },
              },
            },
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
            device: { select: { name: true, os: true, userId: true } },
            group: {
              select: {
                name: true,
                projectId: true,
                keys: { select: { currentGdekVersion: true } },
              },
            },
          },
        }),
  ]);

  // One per group and device, while the group's key is still one the device
  // had. A lost device's own recommendation wins over its revocation's.
  const stillCurrent = (
    keyVersion: number | null,
    keys: { currentGdekVersion: number } | null,
  ): keyVersion is number =>
    keyVersion !== null &&
    keys !== null &&
    keys.currentGdekVersion <= keyVersion;
  const rotationsByKey = new Map<string, RotationRecommendation>();
  for (const row of revocationCandidates) {
    if (stillCurrent(row.keyVersion, row.group.keys)) {
      rotationsByKey.set(`${row.groupId}:${row.deviceId}`, {
        ...row,
        keyVersion: row.keyVersion,
      });
    }
  }
  for (const row of rotationCandidates) {
    if (stillCurrent(row.keyVersion, row.group.keys) && row.device.lostAt) {
      rotationsByKey.set(`${row.groupId}:${row.deviceId}`, {
        ...row,
        keyVersion: row.keyVersion,
        reason: 'DEVICE_LOST',
        createdAt: row.device.lostAt,
      });
    }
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
      ...groupDevices.map(({ device }) => device.userId),
      ...refusalNotices.map(({ device }) => device.userId),
      ...rotations.map(({ device }) => device.userId),
    ]),
  ];
  const users =
    userIds.length === 0
      ? []
      : await prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true, email: true, image: true },
        });
  const usersById = new Map(users.map((found) => [found.id, found]));
  const nameOf = (userId: string) => usersById.get(userId)?.name ?? null;

  const notifications: WorkspaceNotification[] = received.map((invitation) => ({
    type: 'INVITATION_RECEIVED',
    id: invitation.id,
    projectId: invitation.group.project.id,
    projectName: invitation.group.project.name,
    groupId: invitation.group.id,
    groupName: invitation.group.name,
    invitedByName: nameOf(invitation.invitedByUserId),
    createdAt: invitation.createdAt,
  }));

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
              ({ status, device }) =>
                status === 'APPROVED' &&
                (latestEnvelopeVersion(group.id, device.id) ?? 0) <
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
            devices: devices.map(({ device, status, reviewedAt }) => ({
              deviceId: device.id,
              name: device.name,
              os: device.os,
              userId: device.userId,
              status,
              approvedAt: approvedAt(status, reviewedAt),
              latestEnvelopeVersion: latestEnvelopeVersion(group.id, device.id),
            })),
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
        waiting.set(row.device.id, [
          ...(waiting.get(row.device.id) ?? []),
          row,
        ]);
      }
    }
    for (const [deviceId, rows] of waiting) {
      const first = rows[0];
      if (first) {
        notifications.push({
          type: 'DEVICE_APPROVAL',
          id: deviceId,
          projectId: project.id,
          projectName: project.name,
          deviceId,
          deviceName: first.device.name,
          deviceUserName: nameOf(first.device.userId),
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
    const project = notice.group?.project;
    notifications.push({
      type: notice.attemptCount === 0 ? 'DEVICE_LOST' : 'ACCESS_REFUSED',
      id: notice.id,
      refusalReason: notice.reason,
      deviceId: notice.deviceId,
      deviceName: notice.device.name,
      deviceOs: notice.device.os,
      deviceUserName: nameOf(notice.device.userId),
      ...(notice.groupId &&
        notice.group &&
        project && {
          projectId: project.id,
          projectName: project.name,
          groupId: notice.groupId,
          groupName: notice.group.name,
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
    const certificate = device.certificates[0];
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
      groups: device.groups.flatMap((row) => {
        if (seen.has(row.groupId)) {
          return [];
        }
        seen.add(row.groupId);
        return [
          {
            projectId: row.group.projectId,
            groupId: row.groupId,
            groupName: row.group.name,
            status: row.status,
            approvedAt: approvedAt(row.status, row.reviewedAt),
            revokedAt: row.revokedAt,
          },
        ];
      }),
    };
  });

  notifications.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return { projects: responseProjects, devices, notifications };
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
      const [settings, account, limits, cipseq, terms] = await Promise.all([
        prisma.userSettings.findUnique({
          where: { userId: user.id },
          select: SETTINGS_FIELDS,
        }),
        loadAccountType(user.id),
        planLimitsFor(user),
        loadCipSeq(user),
        pendingTerms(user),
      ]);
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
