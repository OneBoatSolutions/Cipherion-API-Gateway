import { Controller, Get, Header, Query, Res } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCookieAuth,
  ApiExtraModels,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
  getSchemaPath,
} from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { enforceLimit, RATE_LIMITS } from '../lib/rate-limit.js';
import {
  MasterMetricsRangeQuery,
  MasterMetricsRangeResponse,
  MasterMetricsResponse,
} from './master-metrics.dto.js';
import { isCustomRange, metricsFor } from './metrics-query.js';
import { MasterOnly } from './master.guard.js';

export const METRICS_DESCRIPTION =
  'Without `from` and `to`: served from a snapshot refreshed every 6 hours, at 00:00, 06:00, 12:00 and 18:00 UTC, so the figures are at most 6 hours old; `generatedAt` is when the snapshot was taken. All in UTC. `today`: since midnight, 4 buckets of 6 hours. `week`: the last 7 days, one per day. `month`: the last 4 weeks (28 days), one per 7 days. `year`: the last 12 calendar months, one per month. Every bucket is present, the current one is partial, and `totals` is the sum of `series`. Encryptions and decryptions are counted from envelope deliveries. Each period also has the platform statistics (API and engine calls, success rates, errors, latency and data by OS, a leaderboard, top endpoints, active and inactive users and projects). With `from` and `to` (at most 366 days, not in the future): one `range`, computed live, limited to 5 a minute; `503` if it takes over 30 seconds. API and engine call counts start when the request counter was deployed.';

@ApiTags('master')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'No valid session' })
@ApiNotFoundResponse({ description: 'Not the master account' })
@ApiExtraModels(MasterMetricsResponse, MasterMetricsRangeResponse)
@MasterOnly()
@Controller('master')
export class MasterMetricsController {
  @ApiOperation({
    summary:
      'Platform-wide counts and statistics for today, the last week, month and year, or a custom range',
    description: `Master account only (\`MASTER_EMAILS\`). ${METRICS_DESCRIPTION}`,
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
  @ApiTooManyRequestsResponse({ description: 'Over 5 custom ranges a minute' })
  @ApiServiceUnavailableResponse({
    description: 'The range took too long, or the rate limit store is down',
  })
  @Header('Cache-Control', 'no-store')
  @Get('metrics')
  async metrics(
    @CurrentUser() user: AuthUser,
    @Query() query: MasterMetricsRangeQuery,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<MasterMetricsResponse | MasterMetricsRangeResponse> {
    if (isCustomRange(query)) {
      await enforceLimit(
        `ratelimit:user:metrics-range:${user.id}`,
        RATE_LIMITS.metricsRangesPerMinute,
        60,
        reply,
      );
    }
    return metricsFor(query);
  }
}
