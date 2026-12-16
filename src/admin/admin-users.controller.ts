import { Controller, Get, Header, Param } from '@nestjs/common';
import {
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import {
  PROFILE_DESCRIPTION,
  UserIdParams,
  UserProfileResponse,
} from '../master/user-profile.dto.js';
import { userProfile } from '../master/user-profile.js';
import { ADMIN_KEY_AUTH } from './admin-key-scheme.js';
import { AdminKeyOnly } from './admin-key.guard.js';

@ApiTags('admin')
@ApiNotFoundResponse({
  description:
    'No `Authorization: Bearer <admin API key>` header, a wrong or revoked key, or no such user',
})
@ApiTooManyRequestsResponse({
  description: 'Over 30 requests a minute for this key',
})
@AdminKeyOnly()
@Controller('admin/users')
export class AdminUsersController {
  @ApiOperation({
    summary: "A user's profile",
    description: `${ADMIN_KEY_AUTH}\n\n${PROFILE_DESCRIPTION}`,
  })
  @ApiParam({ name: 'userId' })
  @ApiOkResponse({ type: UserProfileResponse })
  @Header('Cache-Control', 'no-store')
  @Get(':userId')
  profile(@Param() { userId }: UserIdParams): Promise<UserProfileResponse> {
    return userProfile(userId);
  }
}
