import {
  Body,
  Controller,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
} from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import {
  type CertificateResponse,
  issueCertificate,
} from '../cipseq/device-certificate-issuance.js';
import { DEVICE_ID_PATTERN } from '../cipseq/devices.dto.js';
import { CertificateOnly } from './device-certificate.guard.js';
import { CertificateResponseDto, CsrDto, EngineRoute } from './engine-docs.js';
import { assertDeviceRequestLimit } from './engine-limits.js';

const DEVICE_ID_DOCS = ApiParam({
  name: 'deviceId',
  schema: { type: 'string', pattern: DEVICE_ID_PATTERN.source },
  example: 'dvc_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
});
const LIMITS =
  'Limited per device: 30 enrol or renew requests an hour, 5 new enrolments an hour and 5 renewals a day.';

// Only mounted on the engine listener, so enrolment can't happen over the console
// port. The body isn't a DTO: issueCertificate() parses it itself, so that a bad CSR
// from a known device still counts against its limit.
@DEVICE_ID_DOCS
@ApiConflictResponse({
  description:
    'The CSR belongs to a retired certificate: make a new key and CSR',
})
@Controller('cipseq/devices/:deviceId/certificate')
export class DeviceCertificatesController {
  // Session only. Never @Public().
  @ApiOperation({
    summary: 'Enrol the device: get its client certificate',
    description: `Engine listener only, on a pinned TLS connection without a client certificate. Replaces any earlier certificate at once, and the owner is told about it. ${LIMITS}`,
  })
  @EngineRoute('session')
  @ApiBody({ type: CsrDto })
  @ApiCreatedResponse({ type: CertificateResponseDto })
  @ApiOkResponse({
    type: CertificateResponseDto,
    description: 'The exact same CSR again, while its certificate is current',
  })
  @ApiForbiddenResponse({
    description: 'The device or its owner is inactive',
  })
  @ApiNotFoundResponse({
    description: 'Unknown device, or one that is not yours',
  })
  @Post()
  async enrol(
    @CurrentUser() user: AuthUser,
    @Param('deviceId') deviceId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<CertificateResponse> {
    // The same answer as an unknown device.
    if (!DEVICE_ID_PATTERN.test(deviceId)) {
      throw new NotFoundException();
    }
    await assertDeviceRequestLimit(deviceId);
    const result = await issueCertificate({
      operation: 'ENROL',
      deviceId,
      actorId: user.id,
      body,
    });
    void reply.code(result.status);
    return result.certificate;
  }

  // Certificate only: the engine renews on its own, without its owner signed in.
  @ApiOperation({
    summary: 'Renew the device certificate with a new key',
    description: `Engine listener only, with the current certificate and no session. The old certificate keeps working for 24 hours. A superseded certificate can only repeat the renewal it already made. ${LIMITS}`,
  })
  @EngineRoute('certificate')
  @ApiBody({ type: CsrDto })
  @ApiCreatedResponse({ type: CertificateResponseDto })
  @ApiOkResponse({
    type: CertificateResponseDto,
    description: 'The same renewal again, while its certificate is current',
  })
  @ApiForbiddenResponse({
    description:
      "The device or its owner is inactive, or the path's device isn't the certificate's",
  })
  @CertificateOnly()
  @Post('renew')
  async renew(
    @Req() request: FastifyRequest,
    @Param('deviceId') deviceId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<CertificateResponse> {
    if (!request.devicePeer) {
      throw new UnauthorizedException();
    }
    const result = await issueCertificate({
      operation: 'RENEW',
      deviceId,
      peer: request.devicePeer,
      body,
    });
    void reply.code(result.status);
    return result.certificate;
  }
}
