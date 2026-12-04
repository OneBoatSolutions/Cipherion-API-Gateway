import { Controller, Get, Header, Query, Req, Res } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiExtraModels,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  getSchemaPath,
} from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { enforceLimit, RATE_LIMITS } from '../lib/rate-limit.js';
import {
  MasterMetricsRangeQuery,
  MasterMetricsRangeResponse,
  MasterMetricsResponse,
} from '../master/master-metrics.dto.js';
import { METRICS_DESCRIPTION } from '../master/master-metrics.controller.js';
import { isCustomRange, metricsFor } from '../master/metrics-query.js';
import { AdminKeyOnly } from './admin-key.guard.js';

// The same figures as GET /master/metrics, for management dashboards that
// have an admin API key instead of an account. Call it from a server, never
// from a browser: the key would be visible to anyone opening the page.
@ApiTags('admin')
@ApiBearerAuth()
@ApiNotFoundResponse({
  description: 'No admin API key, or a wrong or revoked one',
})
@ApiExtraModels(MasterMetricsResponse, MasterMetricsRangeResponse)
@AdminKeyOnly()
@Controller('admin')
export class AdminMetricsController {
  @ApiOperation({
    summary: 'Platform-wide counts and statistics, with an admin API key',
    description: `Send \`Authorization: Bearer <admin API key>\`; master accounts create keys. 30 requests a minute per key. ${METRICS_DESCRIPTION}`,
  })
  @ApiOkResponse({
    schema: {
      oneOf: [
        { $ref: getSchemaPath(MasterMetricsResponse) },
        { $ref: getSchemaPath(MasterMetricsRangeResponse) },
      ],
    },
  })
  @ApiBadRequestResponse({ description: 'An invalid range' })
  @ApiTooManyRequestsResponse({
    description: 'Over 30 requests or 5 custom ranges a minute for this key',
  })
  @ApiServiceUnavailableResponse({
    description: 'The range took too long, or a store is down',
  })
  @Header('Cache-Control', 'no-store')
  @Get('metrics')
  async metrics(
    @Req() request: FastifyRequest,
    @Query() query: MasterMetricsRangeQuery,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<MasterMetricsResponse | MasterMetricsRangeResponse> {
    if (isCustomRange(query)) {
      await enforceLimit(
        `ratelimit:admin-key:metrics-range:${request.adminKeyId}`,
        RATE_LIMITS.metricsRangesPerMinute,
        60,
        reply,
      );
    }
    return metricsFor(query);
  }
}
