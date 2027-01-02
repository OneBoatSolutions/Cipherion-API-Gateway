import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { IsEmail, MaxLength } from 'class-validator';
import type { FastifyRequest } from 'fastify';
import {
  addMasterAccount,
  listMasterAccounts,
  removeMasterAccount,
} from '../master/master-accounts.js';
import { ADMIN_KEY_AUTH } from './admin-key-scheme.js';
import { AdminKeyOnly } from './admin-key.guard.js';

export class MasterEmailDto {
  @ApiProperty({
    format: 'email',
    description:
      'The account to make a master. It need not exist yet: it becomes a master once it signs up and verifies this address',
  })
  @IsEmail()
  @MaxLength(254)
  email!: string;
}

export class MasterEmailParams {
  @IsEmail()
  @MaxLength(254)
  email!: string;
}

export class MasterAccountResponse {
  @ApiProperty({ format: 'email', description: 'Lower-case' })
  email!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The account with that email, or null if nobody has signed up with it',
  })
  accountId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  name!: string | null;

  @ApiProperty({
    description:
      'Only a verified address is a master. False also when there is no account',
  })
  verified!: boolean;

  @ApiProperty()
  addedAt!: Date;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The master account that created the admin API key used; null for one from MASTER_EMAILS',
  })
  addedByUserId!: string | null;
}

const MASTER_POWERS =
  'A master account has no plan limits, sees the platform statistics, creates admin API keys and approves refunds.';
const RECORDED =
  'Audited under the master account that created the key, and emailed to every master account. Other gateway instances see the change within 30 seconds.';

@ApiTags('admin')
@ApiNotFoundResponse({
  description:
    'No `Authorization: Bearer <admin API key>` header, or a wrong or revoked key',
})
@ApiTooManyRequestsResponse({
  description: 'Over 30 requests a minute for this key',
})
@AdminKeyOnly()
@Controller('admin/masters')
export class AdminMastersController {
  @ApiOperation({
    summary: 'List the master accounts',
    description: `${ADMIN_KEY_AUTH}\n\n${MASTER_POWERS} Oldest first.`,
  })
  @ApiOkResponse({ type: [MasterAccountResponse] })
  @Header('Cache-Control', 'no-store')
  @Get()
  list(): Promise<MasterAccountResponse[]> {
    return listMasterAccounts();
  }

  @ApiOperation({
    summary: 'Make an account a master account',
    description: [ADMIN_KEY_AUTH, '', MASTER_POWERS, RECORDED].join('\n'),
  })
  @ApiCreatedResponse({ type: MasterAccountResponse })
  @ApiBadRequestResponse({ description: 'Not an email address' })
  @ApiConflictResponse({ description: 'Already a master account' })
  @Post()
  add(
    @Req() request: FastifyRequest,
    @Body() { email }: MasterEmailDto,
  ): Promise<MasterAccountResponse> {
    return addMasterAccount(request.adminKeyId!, email);
  }

  @ApiOperation({
    summary: 'Remove a master account',
    description: [
      ADMIN_KEY_AUTH,
      '',
      'The account stays, with the limits of its plan. Admin API keys it created keep working until revoked. The last master account can be removed too.',
      RECORDED,
    ].join('\n'),
  })
  @ApiParam({ name: 'email', format: 'email' })
  @ApiNoContentResponse({ description: 'Removed' })
  @ApiNotFoundResponse({ description: 'Not a master account' })
  @ApiBadRequestResponse({ description: 'Not an email address' })
  @HttpCode(204)
  @Delete(':email')
  async remove(
    @Req() request: FastifyRequest,
    @Param() { email }: MasterEmailParams,
  ): Promise<void> {
    await removeMasterAccount(request.adminKeyId!, email);
  }
}
