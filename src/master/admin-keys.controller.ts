import {
  Body,
  Controller,
  Delete,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { confirmPassword } from '../auth/password-check.js';
import { RateLimit } from '../lib/rate-limit.guard.js';
import {
  AdminKeyResponse,
  CreateAdminKeyDto,
  CreatedAdminKeyResponse,
  PasswordDto,
} from './admin-keys.dto.js';
import { createAdminKey, listAdminKeys, revokeAdminKey } from './admin-keys.js';
import { MasterOnly } from './master.guard.js';

const PASSWORD_ERRORS =
  'Wrong password, or the account has no password. Five wrong passwords in 15 minutes answer 429';

// Every route needs the password again, so a stolen session alone can't make a
// key that outlives it.
@ApiTags('master')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'No valid session' })
@ApiNotFoundResponse({ description: 'Not the master account' })
@ApiBadRequestResponse({ description: 'Validation failed' })
@ApiForbiddenResponse({ description: PASSWORD_ERRORS })
@ApiTooManyRequestsResponse({
  description: 'Too many wrong passwords, or too many writes',
})
@MasterOnly()
@Controller('master/admin-keys')
export class AdminKeysController {
  @ApiOperation({
    summary: 'Create an admin API key for /admin/metrics',
    description:
      'The key is in this response only. Every master account is emailed. Audited as `admin_key.created`.',
  })
  @ApiCreatedResponse({ type: CreatedAdminKeyResponse })
  @ApiConflictResponse({ description: '10 keys are already active' })
  @RateLimit()
  @Post()
  async create(
    @CurrentUser() user: AuthUser,
    @Body() body: CreateAdminKeyDto,
  ): Promise<CreatedAdminKeyResponse> {
    await confirmPassword(user.id, body.password);
    return createAdminKey(user.id, body.name);
  }

  @ApiOperation({
    summary: 'List the admin API keys, revoked ones included',
    description:
      'Newest first. Never returns a key. A POST so the password stays out of the URL.',
  })
  @ApiOkResponse({ type: [AdminKeyResponse] })
  @RateLimit()
  @HttpCode(200)
  @Post('list')
  async list(
    @CurrentUser() user: AuthUser,
    @Body() body: PasswordDto,
  ): Promise<AdminKeyResponse[]> {
    await confirmPassword(user.id, body.password);
    return listAdminKeys();
  }

  @ApiOperation({
    summary: 'Revoke an admin API key',
    description:
      'It stops working on its next request. Revoking a revoked key answers 204 again. Every master account is emailed. Audited as `admin_key.revoked`.',
  })
  @ApiNoContentResponse({ description: 'Revoked' })
  @RateLimit()
  @HttpCode(204)
  @Delete(':keyId')
  async revoke(
    @CurrentUser() user: AuthUser,
    @Param('keyId', ParseUUIDPipe) keyId: string,
    @Body() body: PasswordDto,
  ): Promise<void> {
    await confirmPassword(user.id, body.password);
    await revokeAdminKey(user.id, keyId);
  }
}
