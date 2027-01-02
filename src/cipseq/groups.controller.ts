import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import {
  ApiBadGatewayResponse,
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { auditEvent } from './audit.js';
import { isRecordNotFound, isUniqueViolation } from './cipseq-errors.js';
import { confirmsName, groupDeletionWrites } from './deletions.js';
import { countMissingEnvelopes, startEnvelopeJob } from './device-envelopes.js';
import { isEnvelopeJobRunning } from './envelope-jobs.js';
import { createGroupKeys } from './group-keys.js';
import {
  currentGdekVersion,
  findGroupForAdmin,
  findGroupForGroupAdmin,
  findGroupForMember,
  GROUP_FIELDS,
  toGroupResponse,
} from './group-access.js';
import {
  CreateGroupDto,
  GroupMemberResponse,
  GroupPassphraseDto,
  GroupResponse,
  RotatedGroupResponse,
  UpdateGroupDto,
  UpdateGroupMemberDto,
} from './groups.dto.js';
import { assertGroupAllowed, seatCheckAround } from './plan-limits.js';
import { ConfirmNameDto } from './projects.dto.js';
import { findProjectForAdmin } from './project-access.js';
import { assertMayRevokeMember, memberFromGroupWrites } from './revocations.js';
import { withPassphraseAttempt } from './with-passphrase-attempt.js';
import { RateLimit } from '../lib/rate-limit.guard.js';

const FIRST_GDEK_VERSION = 1;
const ROTATION_INTERVAL_MS = 48 * 60 * 60 * 1000;
const MEMBER_FIELDS = { userId: true, role: true, createdAt: true } as const;

@ApiTags('cipseq')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'No valid session' })
@Controller('cipseq/projects/:projectId/groups')
export class GroupsController {
  @ApiOperation({
    summary: 'Create a group with the project admin as its admin',
  })
  @ApiCreatedResponse({ type: GroupResponse })
  @ApiBadRequestResponse({ description: 'Validation failed' })
  @ApiForbiddenResponse({
    description:
      'Not the project admin, an incorrect passphrase, or PLAN_LIMIT_REACHED (the free plan allows no more groups in this project)',
  })
  @ApiNotFoundResponse({ description: 'No such project' })
  @ApiConflictResponse({ description: 'The project is not initialised' })
  @ApiTooManyRequestsResponse({ description: 'Too many incorrect passphrases' })
  @ApiServiceUnavailableResponse({ description: 'A dependency is unavailable' })
  @ApiBadGatewayResponse({ description: 'The KMS call failed' })
  @RateLimit()
  @Post()
  async create(
    @CurrentUser() user: AuthUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body() { name, description, passphrase }: CreateGroupDto,
  ): Promise<GroupResponse> {
    const project = await findProjectForAdmin(projectId, user.id);
    if (project.keys?.currentKeyVersion == null) {
      throw new ConflictException('The project is not initialised');
    }
    // Before the passphrase is tried, so a refusal doesn't use an attempt.
    await assertGroupAllowed(project);

    const devices = await cipseqPrisma.device.findMany({
      where: { userId: user.id, status: 'ACTIVE' },
      select: { id: true },
    });

    const id = randomUUID();
    const group = await withPassphraseAttempt(projectId, async () => {
      const keys = await createGroupKeys(projectId, id, passphrase);
      return cipseqPrisma.$transaction(async (tx) => {
        await assertGroupAllowed(project, tx);
        const created = await tx.group.create({
          data: {
            id,
            projectId,
            name,
            description,
            keys: {
              create: { ...keys, currentGdekVersion: FIRST_GDEK_VERSION },
            },
            keyVersions: { create: { gdekVersion: FIRST_GDEK_VERSION } },
            members: { create: { userId: user.id, role: 'ADMIN' } },
            devices: {
              create: devices.map(({ id: deviceId }) => ({
                deviceId,
                status: 'PENDING_APPROVAL' as const,
              })),
            },
          },
          select: GROUP_FIELDS,
        });
        await auditEvent(
          user.id,
          'group.created',
          projectId,
          { groupId: id, name },
          tx,
        );
        return created;
      });
    });
    return toGroupResponse(group, 'ADMIN');
  }

  @ApiOperation({ summary: "Update a group's name or description" })
  @ApiOkResponse({ type: GroupResponse })
  @ApiBadRequestResponse({ description: 'Validation failed' })
  @ApiForbiddenResponse({ description: 'Not the project admin' })
  @ApiNotFoundResponse({ description: 'No such project or group' })
  @RateLimit()
  @Patch(':groupId')
  async update(
    @CurrentUser() user: AuthUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('groupId', ParseUUIDPipe) groupId: string,
    @Body() { name, description }: UpdateGroupDto,
  ): Promise<GroupResponse> {
    const { group } = await findGroupForAdmin(projectId, groupId, user.id);

    // Fields that weren't sent are undefined, which Prisma leaves unchanged.
    const changes = { name, description };
    const changed = Object.entries(changes)
      .filter(([, value]) => value !== undefined)
      .map(([field]) => field);
    if (changed.length === 0) {
      return toGroupResponse(group, 'ADMIN');
    }

    const [updated] = await cipseqPrisma.$transaction([
      cipseqPrisma.group.update({
        where: { id: groupId },
        data: changes,
        select: GROUP_FIELDS,
      }),
      auditEvent(user.id, 'group.updated', projectId, {
        groupId,
        name: name ?? group.name,
        changed,
      }),
    ]);
    return toGroupResponse(updated, 'ADMIN');
  }

  // The keys, members and devices stay, so un-archiving brings the group back as
  // it was. Members lose access meanwhile, and engines can't fetch its envelopes.
  @ApiOperation({ summary: 'Archive a group' })
  @ApiNoContentResponse({ description: 'Archived' })
  @ApiBadRequestResponse({ description: 'Invalid id' })
  @ApiForbiddenResponse({ description: 'Not the project admin' })
  @ApiNotFoundResponse({ description: 'No such project or group' })
  @ApiConflictResponse({ description: 'Already archived' })
  @HttpCode(204)
  @RateLimit()
  @Post(':groupId/archive')
  async archive(
    @CurrentUser() user: AuthUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('groupId', ParseUUIDPipe) groupId: string,
  ): Promise<void> {
    const { group } = await findGroupForAdmin(projectId, groupId, user.id, {
      includeArchived: true,
    });
    if (group.archivedAt) {
      throw new ConflictException('The group is already archived');
    }

    await cipseqPrisma.$transaction([
      cipseqPrisma.group.update({
        where: { id: groupId },
        data: { archivedAt: new Date() },
      }),
      auditEvent(user.id, 'group.archived', projectId, {
        groupId,
        name: group.name,
      }),
    ]);
  }

  // An archived group doesn't count towards the free plan, so un-archiving checks
  // it again, the same way creating one does. The project must be live: its groups
  // come back with it, not on their own.
  @ApiOperation({ summary: 'Un-archive a group' })
  @ApiNoContentResponse({ description: 'Un-archived' })
  @ApiBadRequestResponse({ description: 'Invalid id' })
  @ApiForbiddenResponse({
    description:
      "Not the project admin, or `code: PLAN_LIMIT_REACHED`: the plan allows no more groups in this project (`limit: groupsPerProject`), or its people would need more seats than a company plan has (`limit: seats`)",
  })
  @ApiNotFoundResponse({ description: 'No such project or group' })
  @ApiConflictResponse({
    description: 'Not archived, or the project is archived',
  })
  @HttpCode(204)
  @RateLimit()
  @Post(':groupId/unarchive')
  async unarchive(
    @CurrentUser() user: AuthUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('groupId', ParseUUIDPipe) groupId: string,
  ): Promise<void> {
    const { project, group } = await findGroupForAdmin(
      projectId,
      groupId,
      user.id,
      { includeArchived: true },
    );
    if (project.archivedAt) {
      throw new ConflictException(
        'The project is archived. Un-archive the project first',
      );
    }
    if (!group.archivedAt) {
      throw new ConflictException('The group is not archived');
    }
    await assertGroupAllowed(project);

    await cipseqPrisma.$transaction(async (tx) => {
      await assertGroupAllowed(project, tx);
      const checkSeats = await seatCheckAround(project.adminUserId, tx);
      const { count } = await tx.group.updateMany({
        where: {
          id: groupId,
          archivedAt: { not: null },
          deletedAt: null,
          project: { archivedAt: null },
        },
        data: { archivedAt: null },
      });
      // Changed by a concurrent request.
      if (count === 0) {
        throw new ConflictException('The group is not archived');
      }
      await checkSeats();
      await auditEvent(
        user.id,
        'group.unarchived',
        projectId,
        { groupId, name: group.name },
        tx,
      );
    });
  }

  // Permanent: the wrapped keys are destroyed, so nothing encrypted in this group
  // can ever be decrypted again. The row stays, with its name, for the operation
  // records and the audit trail (src/cipseq/deletions.ts).
  @ApiOperation({ summary: 'Permanently delete a group' })
  @ApiNoContentResponse({ description: 'Deleted' })
  @ApiBadRequestResponse({
    description: 'Invalid id, or confirmName is not the exact name',
  })
  @ApiForbiddenResponse({ description: 'Not the project admin' })
  @ApiNotFoundResponse({ description: 'No such project or group' })
  @ApiConflictResponse({ description: 'An envelope job is running' })
  @HttpCode(204)
  @RateLimit()
  @Delete(':groupId')
  async delete(
    @CurrentUser() user: AuthUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('groupId', ParseUUIDPipe) groupId: string,
    @Body() { confirmName }: ConfirmNameDto,
  ): Promise<void> {
    const { group } = await findGroupForAdmin(projectId, groupId, user.id, {
      includeArchived: true,
    });
    if (!confirmsName(group.name, confirmName)) {
      throw new BadRequestException('confirmName must be the exact name');
    }
    const job = await cipseqPrisma.envelopeJob.findUnique({
      where: { groupId },
      select: { status: true, lastActiveAt: true },
    });
    if (isEnvelopeJobRunning(job)) {
      throw new ConflictException(
        'An envelope job is running in this group. Try again when it finishes',
      );
    }

    await cipseqPrisma.$transaction([
      ...groupDeletionWrites(group),
      auditEvent(user.id, 'group.deleted', projectId, {
        groupId,
        name: group.name,
        permanent: true,
      }),
    ]);
  }

  // Replaces the wrapped group root key and GDEK, and bumps the version. The old
  // pair is overwritten, not kept. A background job then creates envelopes at the
  // new version for every approved device, and older envelopes stay live.
  @ApiOperation({ summary: "Rotate a group's keys" })
  @ApiOkResponse({ type: RotatedGroupResponse })
  @ApiBadRequestResponse({ description: 'Validation failed' })
  @ApiForbiddenResponse({
    description: 'Not the project admin, or an incorrect passphrase',
  })
  @ApiNotFoundResponse({ description: 'No such project or group' })
  @ApiConflictResponse({
    description:
      'Rotated within the last 48 hours, or a concurrent rotation got there first',
  })
  @ApiTooManyRequestsResponse({ description: 'Too many incorrect passphrases' })
  @ApiServiceUnavailableResponse({ description: 'A dependency is unavailable' })
  @ApiBadGatewayResponse({ description: 'The KMS call failed' })
  @HttpCode(200)
  @RateLimit()
  @Post(':groupId/rotate')
  async rotate(
    @CurrentUser() user: AuthUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('groupId', ParseUUIDPipe) groupId: string,
    @Body() { passphrase }: GroupPassphraseDto,
  ): Promise<RotatedGroupResponse> {
    const { group } = await findGroupForAdmin(projectId, groupId, user.id);
    const fromVersion = currentGdekVersion(group);
    const toVersion = fromVersion + 1;

    // Checked before the KMS call, so a rotation that isn't allowed yet doesn't
    // use up an attempt. Version 1 comes from creating the group, not a rotation.
    const lastRotation = await cipseqPrisma.groupKeyVersion.findFirst({
      where: { groupId, gdekVersion: { gt: FIRST_GDEK_VERSION } },
      orderBy: { gdekVersion: 'desc' },
      select: { createdAt: true },
    });
    if (lastRotation) {
      const allowedAt = lastRotation.createdAt.getTime() + ROTATION_INTERVAL_MS;
      if (Date.now() < allowedAt) {
        throw new ConflictException({
          statusCode: 409,
          message: 'This group was rotated in the last 48 hours',
          rotationAllowedAt: new Date(allowedAt),
        });
      }
    }

    await withPassphraseAttempt(projectId, async () => {
      const keys = await createGroupKeys(projectId, groupId, passphrase);
      try {
        await cipseqPrisma.$transaction([
          // The primary key rejects a second rotation from the same version.
          cipseqPrisma.groupKeyVersion.create({
            data: { groupId, gdekVersion: toVersion },
          }),
          cipseqPrisma.groupKeys.update({
            where: { groupId },
            data: { ...keys, currentGdekVersion: toVersion },
          }),
          auditEvent(user.id, 'group.key_rotated', projectId, {
            groupId,
            fromVersion,
            toVersion,
          }),
        ]);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ConflictException(
            'The group was rotated by another request',
          );
        }
        throw error;
      }
    });

    const envelopesToCreate = await countMissingEnvelopes([groupId]);
    await startEnvelopeJob(
      user.id,
      projectId,
      [groupId],
      passphrase,
      'ROTATION',
    );

    return Object.assign(
      toGroupResponse(
        { ...group, keys: { currentGdekVersion: toVersion } },
        'ADMIN',
      ),
      { envelopesToCreate },
    );
  }

  @ApiOperation({ summary: "Change a group member's role" })
  @ApiOkResponse({ type: GroupMemberResponse })
  @ApiBadRequestResponse({
    description: 'Validation failed, or the member is the project admin',
  })
  @ApiForbiddenResponse({ description: 'Not the project admin' })
  @ApiNotFoundResponse({ description: 'No such project, group or member' })
  @ApiConflictResponse({ description: 'The group already has an acting admin' })
  @RateLimit()
  @Patch(':groupId/members/:userId')
  async updateMember(
    @CurrentUser() user: AuthUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('groupId', ParseUUIDPipe) groupId: string,
    @Param('userId') userId: string,
    @Body() { role }: UpdateGroupMemberDto,
  ): Promise<GroupMemberResponse> {
    const { project } = await findGroupForAdmin(projectId, groupId, user.id);
    if (userId === project.adminUserId) {
      throw new BadRequestException(
        "The project admin's group role can't be changed",
      );
    }

    try {
      const [member] = await cipseqPrisma.$transaction([
        cipseqPrisma.groupMember.update({
          where: { groupId_userId: { groupId, userId } },
          data: { role },
          select: MEMBER_FIELDS,
        }),
        auditEvent(user.id, 'group.member_role_changed', projectId, {
          groupId,
          targetUserId: userId,
          role,
        }),
      ]);
      return member;
    } catch (error) {
      if (isRecordNotFound(error)) {
        throw new NotFoundException();
      }
      // A partial unique index allows one acting admin per group.
      if (isUniqueViolation(error)) {
        throw new ConflictException('The group already has an acting admin');
      }
      throw error;
    }
  }

  // Takes effect at once and doesn't rotate the keys, so the GDEK version stays.
  // The member's devices lose every version of their envelopes for this group.
  @ApiOperation({ summary: 'Revoke a member from a group' })
  @ApiOkResponse({ type: GroupResponse })
  @ApiBadRequestResponse({
    description: 'The member is the project admin or the caller',
  })
  @ApiForbiddenResponse({ description: 'Not a group admin' })
  @ApiNotFoundResponse({ description: 'No such project, group or member' })
  @HttpCode(200)
  @RateLimit()
  @Post(':groupId/members/:userId/revoke')
  async revoke(
    @CurrentUser() user: AuthUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('groupId', ParseUUIDPipe) groupId: string,
    @Param('userId') userId: string,
  ): Promise<GroupResponse> {
    const { project, group, isProjectAdmin } = await findGroupForGroupAdmin(
      projectId,
      groupId,
      user.id,
    );
    assertMayRevokeMember({
      actorUserId: user.id,
      adminUserId: project.adminUserId,
      targetUserId: userId,
    });

    try {
      await cipseqPrisma.$transaction([
        ...memberFromGroupWrites(user.id, groupId, userId),
        auditEvent(user.id, 'group.member_revoked', projectId, {
          groupId,
          targetUserId: userId,
        }),
      ]);
    } catch (error) {
      if (isRecordNotFound(error)) {
        throw new NotFoundException();
      }
      throw error;
    }

    return toGroupResponse(group, isProjectAdmin ? 'ADMIN' : 'ACTING_ADMIN');
  }

  // The same as being revoked, by the member themselves: their devices lose this
  // group's envelopes, and the keys don't rotate. An acting admin can leave too,
  // which leaves the group without one. The project admin can't: a project has
  // exactly one admin.
  @ApiOperation({ summary: 'Leave a group' })
  @ApiNoContentResponse({ description: 'Left' })
  @ApiBadRequestResponse({ description: 'The caller is the project admin' })
  @ApiNotFoundResponse({
    description: 'No such project or group, or not in it',
  })
  @HttpCode(204)
  @RateLimit()
  @Post(':groupId/leave')
  async leave(
    @CurrentUser() user: AuthUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('groupId', ParseUUIDPipe) groupId: string,
  ): Promise<void> {
    const { group, isProjectAdmin } = await findGroupForMember(
      projectId,
      groupId,
      user.id,
    );
    if (isProjectAdmin) {
      throw new BadRequestException("The project admin can't leave a group");
    }

    try {
      await cipseqPrisma.$transaction([
        ...memberFromGroupWrites(user.id, groupId, user.id),
        auditEvent(user.id, 'group.member_left', projectId, {
          groupId,
          name: group.name,
        }),
      ]);
    } catch (error) {
      // Left or was revoked by a concurrent request.
      if (isRecordNotFound(error)) {
        throw new NotFoundException();
      }
      throw error;
    }
  }
}
