import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, Max, Min } from 'class-validator';
import { DEFAULT_DEBUG_MINUTES, MAX_DEBUG_MINUTES } from './debug-mode.js';

export const DEBUG_MODE_DESCRIPTION = `While debug mode is on, every request on both ports (console and engine), from anyone, is printed on the gateway terminal: the listener, method, path without its query string, status, time taken and the id of the user, device or admin key. Never a body, a header, a cookie, a token or an email (a path parameter that could hold one is printed as its name). It always turns itself off after \`minutes\` (at most ${MAX_DEBUG_MINUTES}). Every gateway instance sees it within 5 seconds.`;

export const DEBUG_MODE_RECORDED =
  'Turning it on or off is audited as `debug.enabled` or `debug.disabled` and emailed to every master account. Turning it on while it is on sets a new end time. Turning it off while it is off changes nothing and records nothing. 503 if Redis is unreachable.';

export class DebugModeDto {
  @ApiProperty({ description: 'On or off' })
  @IsBoolean()
  enabled!: boolean;

  @ApiProperty({
    required: false,
    minimum: 1,
    maximum: MAX_DEBUG_MINUTES,
    default: DEFAULT_DEBUG_MINUTES,
    description: 'How long it stays on, counted from now. Ignored when off',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_DEBUG_MINUTES)
  minutes?: number;
}

export class DebugModeResponse {
  @ApiProperty()
  enabled!: boolean;

  @ApiProperty({
    type: Date,
    nullable: true,
    description: 'When it turns itself off; null while off',
  })
  until!: Date | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The master account that turned it on (for an admin API key, the master account that created the key); null while off',
  })
  enabledByUserId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The admin API key used, if one was',
  })
  enabledWithKeyId!: string | null;
}
