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
