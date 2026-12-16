import { Controller, Get, Header, Param } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { MasterOnly } from './master.guard.js';
import {
  PROFILE_DESCRIPTION,
  UserIdParams,
  UserProfileResponse,
} from './user-profile.dto.js';
import { userProfile } from './user-profile.js';

@ApiTags('master')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'No valid session' })
@ApiNotFoundResponse({
  description: 'Not a master account, or no such user',
})
@MasterOnly()
@Controller('master/users')
export class MasterUsersController {
  @ApiOperation({
    summary: "A user's profile",
    description: `Master account only. The same as \`GET /admin/users/{userId}\` with an admin API key. ${PROFILE_DESCRIPTION}`,
  })
  @ApiParam({ name: 'userId' })
  @ApiOkResponse({ type: UserProfileResponse })
  @Header('Cache-Control', 'no-store')
  @Get(':userId')
  profile(@Param() { userId }: UserIdParams): Promise<UserProfileResponse> {
    return userProfile(userId);
  }
}
