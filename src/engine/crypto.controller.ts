import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Param,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import {
  deliverEnvelope,
  type EnvelopeDelivery,
} from '../cipseq/envelope-delivery.js';
import {
  ENGINE_VERSION_HEADER,
  ENGINE_VERSION_PATTERN,
  recordOperationResult,
  validationFailed,
} from '../cipseq/operation-audit.js';
import { isMaster } from '../cipseq/plan-limits.js';
import {
  DecryptEnvelopeDto,
  EncryptEnvelopeDto,
  operationAuditOf,
  OperationParams,
  OperationResultDto,
  operationResultOf,
} from './crypto.dto.js';
import { SessionAndCertificate } from './device-certificate.guard.js';
import {
  EngineRoute,
  EnvelopeDeliveryResponse,
  OperationResultResponse,
} from './engine-docs.js';

const ENGINE_VERSION_DOCS = ApiHeader({
  name: 'X-Cipseq-Engine-Version',
  required: false,
  description:
    "The engine's version, 1 to 64 letters, digits or `. + _ -`. Stored on the delivery and, when it changes, on the device",
  schema: { type: 'string', pattern: ENGINE_VERSION_PATTERN.source },
});

const NOT_FOUND =
  'Unknown, archived or deleted group, a group this device is not approved for (recorded, and its admins alerted), or no envelope for that key version';
const PLAN_LIMIT =
  "Enrolling again wouldn't help: the device or its owner is inactive, or the session isn't the device owner's. Or `PLAN_LIMIT_REACHED` with `resetsAt`, once a free account has used its month's encryptions or decryptions";

const peerOf = (request: FastifyRequest) => {
  if (!request.devicePeer) {
    throw new UnauthorizedException();
  }
  return request.devicePeer;
};

// Optional, for engines that don't send it yet. A repeated header arrives joined
// with a comma, which the pattern refuses.
function engineVersionOf(header: string | undefined): string | undefined {
  if (header === undefined) {
    return undefined;
  }
  if (!ENGINE_VERSION_PATTERN.test(header)) {
    throw validationFailed(
      ENGINE_VERSION_HEADER,
      'must be 1 to 64 letters, digits or . + _ -',
    );
  }
  return header;
}

// The only way an envelope leaves the gateway. Both a session and a certificate are
// required, and the device always comes from the certificate, never the request.
@Controller('cipseq/crypto')
export class CryptoController {
  @ApiOperation({
    summary: "Get the group's current envelope, to encrypt",
    description:
      "Engine listener only. Never returns an older key: while the envelope for the current key is still being created, it answers `503` with `Retry-After`. Send the operation-audit fields with `requestId`, or none of them. There is no `itemHash` here (sending one is `400`): the item doesn't exist until it is encrypted, so its hash comes with the result report.",
  })
  @EngineRoute('both')
  @ENGINE_VERSION_DOCS
  @ApiOkResponse({ type: EnvelopeDeliveryResponse })
  @ApiForbiddenResponse({ description: PLAN_LIMIT })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiConflictResponse({
    description: 'This `requestId` was already used for another request',
  })
  @SessionAndCertificate()
  @HttpCode(200)
  @Post('encrypt')
  encrypt(
    @CurrentUser() user: AuthUser,
    @Req() request: FastifyRequest,
    @Headers(ENGINE_VERSION_HEADER) engineVersion: string | undefined,
    @Body() body: EncryptEnvelopeDto,
  ): Promise<EnvelopeDelivery> {
    return deliverEnvelope({
      peer: peerOf(request),
      userId: user.id,
      operation: 'ENCRYPT',
      groupId: body.groupId,
      master: isMaster(user),
      audit: operationAuditOf(body, 'ENCRYPT'),
      engineVersion: engineVersionOf(engineVersion),
    });
  }

  @ApiOperation({
    summary: 'Get the envelope for a key version, to decrypt',
    description:
      'Engine listener only. `status` is `SUPERSEDED` for a version older than the current one. Send the operation-audit fields with `requestId` (including `itemHash`), or none of them.',
  })
  @EngineRoute('both')
  @ENGINE_VERSION_DOCS
  @ApiOkResponse({ type: EnvelopeDeliveryResponse })
  @ApiForbiddenResponse({ description: PLAN_LIMIT })
  @ApiNotFoundResponse({ description: NOT_FOUND })
  @ApiConflictResponse({
    description: 'This `requestId` was already used for another request',
  })
  @SessionAndCertificate()
  @HttpCode(200)
  @Post('decrypt')
  decrypt(
    @CurrentUser() user: AuthUser,
    @Req() request: FastifyRequest,
    @Headers(ENGINE_VERSION_HEADER) engineVersion: string | undefined,
    @Body() body: DecryptEnvelopeDto,
  ): Promise<EnvelopeDelivery> {
    return deliverEnvelope({
      peer: peerOf(request),
      userId: user.id,
      operation: 'DECRYPT',
      groupId: body.groupId,
      gdekVersion: body.gdekVersion,
      master: isMaster(user),
      audit: operationAuditOf(body, 'DECRYPT'),
      engineVersion: engineVersionOf(engineVersion),
    });
  }

  // The engine reports how the operation went, after it has answered the
  // extension or desktop app. Only the device that fetched the envelope can
  // report on it; anyone else gets 404, so ids can't be probed.
  @ApiOperation({
    summary: 'Report how an operation went',
    description:
      'Engine listener only. For a fetch sent with `requestId`. Sending the same result again answers `200`. Limited apart from fetches, 60 per device a minute.',
  })
  @EngineRoute('both')
  @ApiParam({
    name: 'requestId',
    format: 'uuid',
    description: 'The `requestId` sent with the fetch',
  })
  @ApiOkResponse({ type: OperationResultResponse })
  @ApiNotFoundResponse({
    description:
      "Unknown id, another device's operation, or a fetch that was refused",
  })
  @ApiConflictResponse({
    description: 'A different result was already stored for this operation',
  })
  @SessionAndCertificate('results')
  @HttpCode(200)
  @Post('operations/:requestId/result')
  async result(
    @Req() request: FastifyRequest,
    @Param() { requestId }: OperationParams,
    @Body() body: OperationResultDto,
  ): Promise<{ requestId: string }> {
    await recordOperationResult(
      peerOf(request).deviceId,
      requestId,
      operationResultOf(body),
    );
    return { requestId };
  }
}
