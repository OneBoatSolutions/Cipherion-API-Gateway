import {
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { prisma } from '../lib/prisma.js';
import { RateLimit } from '../lib/rate-limit.guard.js';
import {
  ACCESS_REFUSAL_LIST_LIMIT,
  AccessRefusalListResponse,
} from './access-refusals.dto.js';
import { auditEvent } from './audit.js';
import { findGroupForAdmin, findGroupForGroupAdmin } from './group-access.js';

// Refused access attempts (src/cipseq/access-refusals.ts): their alerts, and
// each group's list for its admins.
@ApiTags('cipseq')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'No valid session' })
@Controller('cipseq')
export class AccessRefusalsController {
  // A repeat click answers the same, so it isn't an error.
  @ApiOperation({ summary: 'Dismiss a refused-access or lost-device alert' })
  @ApiNoContentResponse({ description: 'Dismissed' })
  @ApiBadRequestResponse({ description: 'Invalid id' })
  @HttpCode(204)
  @RateLimit()
  @Post('access-refusals/notices/:noticeId/dismiss')
  async dismissNotice(
    @CurrentUser() user: AuthUser,
    @Param('noticeId', ParseUUIDPipe) noticeId: string,
  ): Promise<void> {
    await cipseqPrisma.$transaction(async (tx) => {
      const { count } = await tx.accessRefusalNotice.updateMany({
        where: { id: noticeId, recipientUserId: user.id, dismissedAt: null },
        data: { dismissedAt: new Date() },
      });
      if (count > 0) {
        await auditEvent(
          user.id,
          'device.access_notice_dismissed',
          null,
          { noticeId },
          tx,
        );
      }
    });
  }

  @ApiOperation({
    summary: 'Refused access attempts in this group',
    description:
      'For the project admin and the group’s acting admin. Devices asking for this group without being approved, and removed or lost devices that were in it being used again.',
  })
  @ApiOkResponse({ type: AccessRefusalListResponse })
  @ApiBadRequestResponse({ description: 'Invalid id' })
  @ApiForbiddenResponse({ description: 'A member who is not a group admin' })
  @ApiNotFoundResponse({
    description: 'No such project or group, or not one the caller is in',
  })
  @Get('projects/:projectId/groups/:groupId/access-refusals')
  async list(
    @CurrentUser() user: AuthUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('groupId', ParseUUIDPipe) groupId: string,
  ): Promise<AccessRefusalListResponse> {
    await findGroupForGroupAdmin(projectId, groupId, user.id);
    const rows = await cipseqPrisma.accessRefusal.findMany({
      where: { groupId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: ACCESS_REFUSAL_LIST_LIMIT + 1,
      select: {
        id: true,
        reason: true,
        userId: true,
        deviceId: true,
        operation: true,
        createdAt: true,
        device: { select: { name: true, os: true } },
      },
    });
    const page = rows.slice(0, ACCESS_REFUSAL_LIST_LIMIT);
    const userIds = [...new Set(page.map(({ userId }) => userId))];
    const users =
      userIds.length === 0
        ? []
        : await prisma.user.findMany({
            where: { id: { in: userIds } },
            select: { id: true, name: true },
          });
    const names = new Map(users.map(({ id, name }) => [id, name]));
    return {
      refusals: page.map((row) => ({
        id: row.id,
        reason: row.reason,
        userId: row.userId,
        userName: names.get(row.userId) ?? null,
        deviceId: row.deviceId,
        deviceName: row.device.name,
        deviceOs: row.device.os,
        operation: row.operation,
        createdAt: row.createdAt,
      })),
      truncated: rows.length > ACCESS_REFUSAL_LIST_LIMIT,
    };
  }

  // The recommendation also goes away on its own once the key is rotated. One
  // notification can stand for both a lost device and its revocation, so this
  // dismisses both.
  @ApiOperation({
    summary: 'Dismiss a key rotation recommendation',
    description:
      'For KEY_ROTATION_RECOMMENDED in GET /workspace, raised after a device that had the key was lost, revoked or deleted, or its user removed or left. Dismissing it again answers 204. A later revocation of the same device raises it again.',
  })
  @ApiNoContentResponse({ description: 'Dismissed' })
  @ApiBadRequestResponse({ description: 'Invalid id' })
  @ApiForbiddenResponse({
    description: 'A member who is not the project admin',
  })
  @ApiNotFoundResponse({
    description:
      'No such project, group or recommendation, or not one the caller is in',
  })
  @HttpCode(204)
  @RateLimit()
  @Post(
    'projects/:projectId/groups/:groupId/rotation-recommendations/:deviceId/dismiss',
  )
  async dismissRotation(
    @CurrentUser() user: AuthUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('groupId', ParseUUIDPipe) groupId: string,
    @Param('deviceId') deviceId: string,
  ): Promise<void> {
    await findGroupForAdmin(projectId, groupId, user.id);
    const lost = {
      deviceId,
      groupId,
      keyVersion: { not: null },
      device: { lostAt: { not: null } },
    };
    const revoked = { deviceId, groupId };
    const now = new Date();
    await cipseqPrisma.$transaction(async (tx) => {
      const [lostRows, revokedRows] = await Promise.all([
        tx.deviceFormerGroup.updateMany({
          where: { ...lost, rotationDismissedAt: null },
          data: { rotationDismissedAt: now },
        }),
        tx.keyRotationRecommendation.updateMany({
          where: { ...revoked, dismissedAt: null },
          data: { dismissedAt: now },
        }),
      ]);
      if (lostRows.count + revokedRows.count > 0) {
        await auditEvent(
          user.id,
          'group.rotation_recommendation_dismissed',
          projectId,
          { deviceId, groupId },
          tx,
        );
        return;
      }
      const [lostRow, revokedRow] = await Promise.all([
        tx.deviceFormerGroup.findFirst({
          where: lost,
          select: { deviceId: true },
        }),
        tx.keyRotationRecommendation.findFirst({
          where: revoked,
          select: { deviceId: true },
        }),
      ]);
      if (!lostRow && !revokedRow) {
        throw new NotFoundException();
      }
    });
  }
}
