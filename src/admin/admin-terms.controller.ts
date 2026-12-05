import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import {
  PublishTermsDto,
  TermsVersionParams,
  TermsVersionResponse,
  TermsVersionSummary,
} from '../terms/terms.dto.js';
import {
  findTerms,
  listTerms,
  publishTerms,
  TERMS_ACCEPTANCE_DAYS,
} from '../terms/terms.js';
import { AdminKeyOnly } from './admin-key.guard.js';

// Publishing the Terms and Conditions from the admin dashboard. Versions are
// never edited or removed: an update is a new version, which every user must
// accept again.
const ADMIN_KEY_AUTH = [
  '**Authentication: an admin API key, sent as a bearer token.** Every request needs the header',
  '`Authorization: Bearer cip_admin_<43 characters>`. There is no session cookie here: a signed-in browser session',
  "is ignored, and a missing, wrong or revoked key answers `404`, so the route isn't revealed.",
  'A master account creates the key with `POST /master/admin-keys`, and it is shown only once.',
  'In Swagger UI, click **Authorize**, paste the key (without `Bearer `) under **adminKey**, then try the route.',
  "Call these routes from the admin dashboard's server, never from a browser, so the key stays secret.",
].join(' ');

@ApiTags('admin')
@ApiNotFoundResponse({
  description:
    'No `Authorization: Bearer <admin API key>` header, or a wrong or revoked key',
})
@ApiTooManyRequestsResponse({
  description: 'Over 30 requests a minute for this key',
})
@AdminKeyOnly()
@Controller('admin/terms')
export class AdminTermsController {
  @ApiOperation({
    summary: 'Publish a new version of the Terms and Conditions',
    description: [
      ADMIN_KEY_AUTH,
      '',
      '**What happens:**',
      '',
      `- The version becomes current at once. Users who exist now have ${TERMS_ACCEPTANCE_DAYS} days to accept it, with a \`TERMS_ACCEPTANCE_REQUIRED\` notification in \`GET /workspace\`.`,
      '- After that, until they accept, they can only sign in and out, read the workspace and accept: every other route answers `403` with `code: TERMS_NOT_ACCEPTED`.',
      '- Anyone who signs up later must accept it before using anything else.',
      '- Every master account is emailed, and the audit trail records `terms.published` with the key used.',
      "- A version can't be changed or removed after publishing. To fix a mistake, publish another version.",
      '',
      '**Example:**',
      '',
      '```',
      'curl -X POST https://<gateway>/api/v1/admin/terms \\',
      '  -H "Authorization: Bearer cip_admin_…" \\',
      '  -H "Content-Type: application/json" \\',
      '  -d \'{ "version": "2026-12", "content": "# Terms and Conditions\\n\\n…" }\'',
      '```',
    ].join('\n'),
  })
  @ApiCreatedResponse({
    type: TermsVersionResponse,
    description: 'Published, and now the current version',
  })
  @ApiBadRequestResponse({
    description:
      '`version` is not 1 to 32 letters, digits or `. _ -`, or `content` is empty or over 200,000 characters',
  })
  @ApiConflictResponse({ description: 'That `version` label already exists' })
  @Post()
  publish(
    @Req() request: FastifyRequest,
    @Body() { version, content }: PublishTermsDto,
  ): Promise<TermsVersionResponse> {
    return publishTerms(request.adminKeyId!, version, content);
  }

  @ApiOperation({
    summary: 'List every published version, newest first',
    description: `${ADMIN_KEY_AUTH}\n\nWithout the text. The first one is current. \`acceptedCount\` is how many users accepted each.`,
  })
  @ApiOkResponse({ type: [TermsVersionSummary] })
  @Header('Cache-Control', 'no-store')
  @Get()
  list(): Promise<TermsVersionSummary[]> {
    return listTerms();
  }

  @ApiOperation({
    summary: 'One version, with its text',
    description: ADMIN_KEY_AUTH,
  })
  @ApiParam({ name: 'termsVersionId', format: 'uuid' })
  @ApiOkResponse({ type: TermsVersionResponse })
  @ApiBadRequestResponse({ description: "`termsVersionId` isn't a UUID" })
  @Header('Cache-Control', 'no-store')
  @Get(':termsVersionId')
  get(
    @Param() { termsVersionId }: TermsVersionParams,
  ): Promise<TermsVersionResponse> {
    return findTerms(termsVersionId);
  }
}
