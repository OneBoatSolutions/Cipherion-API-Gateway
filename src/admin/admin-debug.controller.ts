import { Body, Controller, Get, Header, Put, Req } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import {
  DEBUG_MODE_DESCRIPTION,
  DEBUG_MODE_RECORDED,
  DebugModeDto,
  DebugModeResponse,
} from '../master/debug-mode.dto.js';
import { debugModeState, setDebugMode } from '../master/debug-mode.js';
import { ADMIN_KEY_AUTH } from './admin-key-scheme.js';
import { AdminKeyOnly } from './admin-key.guard.js';

@ApiTags('admin')
@ApiNotFoundResponse({
  description:
    'No `Authorization: Bearer <admin API key>` header, or a wrong or revoked key',
})
@ApiTooManyRequestsResponse({
  description: 'Over 30 requests a minute for this key',
})
@AdminKeyOnly()
@Controller('admin/debug')
export class AdminDebugController {
  @ApiOperation({
    summary: 'Whether debug mode is on',
    description: `${ADMIN_KEY_AUTH}\n\n${DEBUG_MODE_DESCRIPTION}`,
  })
  @ApiOkResponse({ type: DebugModeResponse })
  @Header('Cache-Control', 'no-store')
  @Get()
  get(): DebugModeResponse {
    return debugModeState();
  }

  @ApiOperation({
    summary: 'Turn debug mode on or off',
    description: `${ADMIN_KEY_AUTH}\n\n${DEBUG_MODE_DESCRIPTION}\n\n${DEBUG_MODE_RECORDED} Recorded under the master account that created the key.`,
  })
  @ApiOkResponse({ type: DebugModeResponse })
  @ApiBadRequestResponse({ description: 'Validation failed' })
  @ApiServiceUnavailableResponse({ description: 'Redis is unreachable' })
  @Put()
  set(
    @Req() request: FastifyRequest,
    @Body() { enabled, minutes }: DebugModeDto,
  ): Promise<DebugModeResponse> {
    return setDebugMode(
      { kind: 'key', keyId: request.adminKeyId! },
      enabled,
      minutes,
    );
  }
}
