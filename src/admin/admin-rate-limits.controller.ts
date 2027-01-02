import { Body, Controller, Get, Header, Put, Req } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, Max, Min } from 'class-validator';
import type { FastifyRequest } from 'fastify';
import { ADMIN_KEY_AUTH } from './admin-key-scheme.js';
import { AdminKeyOnly } from './admin-key.guard.js';
import {
  DEFAULT_LIFT_MINUTES,
  MAX_LIFT_MINUTES,
  rateLimitSwitchState,
  setRateLimitSwitch,
} from './rate-limit-switch.js';

const DESCRIPTION = `For flood testing on a staging server. While lifted, every rate limit is off on both ports, for everyone: the per-IP and per-user request limits, the engine listener's per-IP and per-device limits, the admin key and metrics limits, desktop sign-in starts, Better Auth's limits (sign-in, sign-up, and sending and checking email codes), and the wrong-password and wrong-passphrase limits. Not lifted: each email code still allows 3 wrong tries, and alert emails stay throttled. It always restores itself after \`minutes\` (at most ${MAX_LIFT_MINUTES}); every gateway instance sees the switch within 5 seconds. **Only where the server's environment has \`RATE_LIMIT_BYPASS_ALLOWED=true\`**: anywhere else (production) it answers 403.`;

export class RateLimitSwitchDto {
  @ApiProperty({ description: 'true lifts every limit; false restores them' })
  @IsBoolean()
  lifted!: boolean;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: MAX_LIFT_MINUTES,
    default: DEFAULT_LIFT_MINUTES,
    description:
      'How long the limits stay lifted, from now. Ignored when false',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_LIFT_MINUTES)
  minutes?: number;
}

export class RateLimitSwitchResponse {
  @ApiProperty({
    description:
      'Whether this server allows lifting the limits (RATE_LIMIT_BYPASS_ALLOWED)',
  })
  allowed!: boolean;

  @ApiProperty()
  lifted!: boolean;

  @ApiProperty({
    type: Date,
    nullable: true,
    description: 'When the limits come back; null while they are on',
  })
  until!: Date | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The master account that created the admin API key used',
  })
  liftedByUserId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  liftedWithKeyId!: string | null;
}

@ApiTags('admin')
@ApiNotFoundResponse({
  description:
    'No `Authorization: Bearer <admin API key>` header, or a wrong or revoked key',
})
@ApiTooManyRequestsResponse({
  description: 'Over 30 requests a minute for this key, while limits are on',
})
@AdminKeyOnly()
@Controller('admin/rate-limits')
export class AdminRateLimitsController {
  @ApiOperation({
    summary: 'Whether the rate limits are lifted',
    description: `${ADMIN_KEY_AUTH}\n\n${DESCRIPTION}`,
  })
  @ApiOkResponse({ type: RateLimitSwitchResponse })
  @Header('Cache-Control', 'no-store')
  @Get()
  get(): RateLimitSwitchResponse {
    return rateLimitSwitchState();
  }

  @ApiOperation({
    summary: 'Lift or restore every rate limit (staging only)',
    description: `${ADMIN_KEY_AUTH}\n\n${DESCRIPTION}\n\nAudited as \`rate_limits.lifted\` or \`rate_limits.restored\` under the master account that created the key, and emailed to every master account. Lifting again sets a new end time; restoring while on changes nothing.`,
  })
  @ApiOkResponse({ type: RateLimitSwitchResponse })
  @ApiBadRequestResponse({ description: 'Validation failed' })
  @ApiForbiddenResponse({
    description:
      'This server does not allow it (RATE_LIMIT_BYPASS_ALLOWED is not true)',
  })
  @ApiServiceUnavailableResponse({ description: 'Redis is unreachable' })
  @Put()
  set(
    @Req() request: FastifyRequest,
    @Body() { lifted, minutes }: RateLimitSwitchDto,
  ): Promise<RateLimitSwitchResponse> {
    return setRateLimitSwitch(request.adminKeyId!, lifted, minutes);
  }
}
