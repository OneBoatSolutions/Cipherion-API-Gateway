import { Body, Controller, Get, Header, Put } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCookieAuth,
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
import { RateLimit } from '../lib/rate-limit.guard.js';
import {
  DEBUG_MODE_DESCRIPTION,
  DEBUG_MODE_RECORDED,
  DebugModeDto,
  DebugModeResponse,
} from './debug-mode.dto.js';
import { debugModeState, setDebugMode } from './debug-mode.js';
import { MasterOnly } from './master.guard.js';

@ApiTags('master')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'No valid session' })
@ApiNotFoundResponse({ description: 'Not a master account' })
@MasterOnly()
@Controller('master/debug')
export class MasterDebugController {
  @ApiOperation({
    summary: 'Whether debug mode is on',
    description: `Master account only. The same as \`GET /admin/debug\` with an admin API key. ${DEBUG_MODE_DESCRIPTION}`,
  })
  @ApiOkResponse({ type: DebugModeResponse })
  @Header('Cache-Control', 'no-store')
  @Get()
  get(): DebugModeResponse {
    return debugModeState();
  }

  @ApiOperation({
    summary: 'Turn debug mode on or off',
    description: `Master account only. The same as \`PUT /admin/debug\` with an admin API key. ${DEBUG_MODE_DESCRIPTION}\n\n${DEBUG_MODE_RECORDED}`,
  })
  @ApiOkResponse({ type: DebugModeResponse })
  @ApiBadRequestResponse({ description: 'Validation failed' })
  @ApiTooManyRequestsResponse({ description: 'Too many writes' })
  @ApiServiceUnavailableResponse({ description: 'Redis is unreachable' })
  @RateLimit()
  @Put()
  set(
    @CurrentUser() user: AuthUser,
    @Body() { enabled, minutes }: DebugModeDto,
  ): Promise<DebugModeResponse> {
    return setDebugMode({ kind: 'master', userId: user.id }, enabled, minutes);
  }
}
