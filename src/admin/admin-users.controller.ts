import { Controller, Get, Header, Param, Query } from '@nestjs/common';
import {
  ApiBadRequestResponse,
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
import { UserListQuery, UserListResponse } from './user-list.dto.js';
import { listUsers } from './user-list.js';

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
    summary: 'List users, for infinite scroll',
    description: `${ADMIN_KEY_AUTH}\n\nAdmin API key only. Every account, newest first unless \`sort\` and \`order\` say otherwise. Search with \`q\` and narrow with \`plan\`, \`accountType\` and \`verified\`. Each page returns \`nextCursor\`: send it as \`cursor\`, with the same \`sort\` and \`order\`, for the next page; it's null on the last one. \`total\` is on the first page only. A row's \`id\` opens the profile at \`GET /admin/users/{userId}\`. Never the phone number.`,
  })
  @ApiOkResponse({ type: UserListResponse })
  @ApiBadRequestResponse({
    description:
      'Invalid parameters, an invalid cursor, or a cursor for another sort or order',
  })
  @Header('Cache-Control', 'no-store')
  @Get()
  list(@Query() query: UserListQuery): Promise<UserListResponse> {
    return listUsers(query);
  }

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
