import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { Public } from '../auth/decorators/public.decorator.js';
import { clientIp } from '../lib/client-ip.js';
import { RateLimit } from '../lib/rate-limit.guard.js';
import { TermsExempt } from './terms-exempt.decorator.js';
import {
  AcceptTermsDto,
  CurrentTermsResponse,
  TermsAcceptanceResponse,
} from './terms.dto.js';
import {
  acceptTerms,
  readCurrentTerms,
  TERMS_ACCEPTANCE_DAYS,
} from './terms.js';

@ApiTags('terms')
@Controller('terms')
export class TermsController {
  @ApiOperation({
    summary: 'Read the current Terms and Conditions',
    description:
      'No session needed, so the sign-up page can show them. The newest published version.',
  })
  @ApiOkResponse({ type: CurrentTermsResponse })
  @ApiNotFoundResponse({ description: 'No version has been published yet' })
  @Header('Cache-Control', 'no-store')
  @Public()
  @Get('current')
  current(): Promise<CurrentTermsResponse> {
    return readCurrentTerms();
  }

  @ApiOperation({
    summary: 'Accept the current Terms and Conditions',
    description: `Records the acceptance with the time, the client's IP address and browser. Users who existed when a version was published have ${TERMS_ACCEPTANCE_DAYS} days, with a \`TERMS_ACCEPTANCE_REQUIRED\` notification in \`GET /workspace\`; anyone who signs up later must accept first. Until they accept, after that, every other signed-in route answers \`403\` with \`code: TERMS_NOT_ACCEPTED\`, except \`GET /workspace\` and these routes. Accepting again answers \`200\` with the first acceptance.`,
  })
  @ApiCookieAuth()
  @ApiUnauthorizedResponse({ description: 'No valid session' })
  @ApiOkResponse({ type: TermsAcceptanceResponse })
  @ApiBadRequestResponse({ description: "`termsVersionId` isn't a UUID" })
  @ApiNotFoundResponse({
    description: 'No such version, or none has been published',
  })
  @ApiConflictResponse({
    description:
      'Not the current version: a newer one was published. Read it again',
  })
  @ApiTooManyRequestsResponse({ description: 'Too many requests' })
  @TermsExempt()
  @RateLimit()
  @HttpCode(200)
  @Post('accept')
  accept(
    @CurrentUser() user: AuthUser,
    @Req() request: FastifyRequest,
    @Body() { termsVersionId }: AcceptTermsDto,
  ): Promise<TermsAcceptanceResponse> {
    return acceptTerms(user.id, termsVersionId, {
      ipAddress: clientIp(request.headers['x-forwarded-for'], request.ip),
      userAgent: request.headers['user-agent'] ?? null,
    });
  }
}
