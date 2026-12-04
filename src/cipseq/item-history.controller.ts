import {
  Body,
  Controller,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { RateLimit } from '../lib/rate-limit.guard.js';
import { findGroupForGroupAdmin } from './group-access.js';
import {
  ITEM_HISTORY_LIMIT,
  ItemHistoryDto,
  ItemHistoryResponse,
  type ItemOperation,
} from './item-history.dto.js';
import { displayOutcome } from './operation-audit.js';

// Every operation on one encrypted item, by anyone, in one group. An itemHash
// can be computed by anyone holding a token, so it works like a tracking id:
// only the group's admins see the history, and only within their own group.
@ApiTags('cipseq')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'No valid session' })
@Controller('cipseq/projects/:projectId/groups/:groupId/item-history')
export class ItemHistoryController {
  @ApiOperation({
    summary: 'Every encrypt and decrypt of one item in this group',
    description:
      'For the project admin and the group’s acting admin. The values come from the devices and are not proof: use them for support and spotting unusual activity. A POST so the item’s hash stays out of URLs.',
  })
  @ApiOkResponse({ type: ItemHistoryResponse })
  @ApiBadRequestResponse({ description: 'Validation failed' })
  @ApiForbiddenResponse({ description: 'A member who is not a group admin' })
  @ApiNotFoundResponse({
    description: 'No such project or group, or not one the caller is in',
  })
  @ApiTooManyRequestsResponse({ description: 'Too many requests' })
  // A read, but a POST, so it counts with the writes.
  @RateLimit()
  @HttpCode(200)
  @Post()
  async history(
    @CurrentUser() user: AuthUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('groupId', ParseUUIDPipe) groupId: string,
    @Body() { itemHash }: ItemHistoryDto,
  ): Promise<ItemHistoryResponse> {
    await findGroupForGroupAdmin(projectId, groupId, user.id);
    const refusals = await cipseqPrisma.accessRefusal.findMany({
      where: { groupId, itemHash, operation: { not: null } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: ITEM_HISTORY_LIMIT,
      select: {
        operation: true,
        userId: true,
        deviceId: true,
        createdAt: true,
      },
    });
    const rows = await cipseqPrisma.envelopeDelivery.findMany({
      // Only rows an engine with the operation audit sent: they all have a
      // dataKind, a size and a request time.
      where: { groupId, itemHash, outcome: { not: null } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: ITEM_HISTORY_LIMIT + 1,
      select: {
        requestId: true,
        operation: true,
        userId: true,
        deviceId: true,
        gdekVersion: true,
        dataKind: true,
        mimeType: true,
        sizeBytes: true,
        requestedAt: true,
        createdAt: true,
        outcome: true,
        errorCode: true,
        durationMs: true,
        completedAt: true,
        reportedAt: true,
      },
    });
    const now = new Date();
    const operations = rows
      .slice(0, ITEM_HISTORY_LIMIT)
      .flatMap((row): ItemOperation[] => {
        const outcome = displayOutcome(row, now);
        if (
          !row.dataKind ||
          row.sizeBytes === null ||
          !row.requestedAt ||
          !outcome
        ) {
          return [];
        }
        return [
          {
            requestId: row.requestId,
            operation: row.operation,
            userId: row.userId,
            deviceId: row.deviceId,
            gdekVersion: row.gdekVersion,
            dataKind: row.dataKind,
            mimeType: row.mimeType,
            // Below 2^53: the fetch refuses anything larger.
            sizeBytes: Number(row.sizeBytes),
            requestedAt: row.requestedAt,
            receivedAt: row.createdAt,
            outcome,
            errorCode: row.errorCode,
            durationMs: row.durationMs,
            completedAt: row.completedAt,
            reportedAt: row.reportedAt,
          },
        ];
      });
    return {
      operations,
      refusals: refusals.flatMap((row) =>
        row.operation
          ? [
              {
                operation: row.operation,
                userId: row.userId,
                deviceId: row.deviceId,
                refusedAt: row.createdAt,
              },
            ]
          : [],
      ),
      truncated: rows.length > ITEM_HISTORY_LIMIT,
    };
  }
}
