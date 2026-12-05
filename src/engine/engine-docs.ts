import { applyDecorators } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiPayloadTooLargeResponse,
  ApiProperty,
  ApiResponse,
  ApiSecurity,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

// API docs for the engine listener's routes. They're served in the console port's
// /docs (src/openapi.ts), never on the engine port itself.

export const ENGINE_TAG = 'engine';
// Security schemes, declared in src/openapi.ts.
export const SESSION_SCHEME = 'session';
export const CERTIFICATE_SCHEME = 'deviceCertificate';

const RETRY_AFTER = {
  'Retry-After': {
    description: 'Seconds to wait before trying again',
    schema: { type: 'integer' },
  },
} as const;

export class CsrDto {
  @ApiProperty({
    description:
      'Exactly one PEM `CERTIFICATE REQUEST` for a P-256 key, DER up to 4096 bytes. Its subject and extensions are ignored: the KMS sets the identity. Renewal needs a new key',
    example:
      '-----BEGIN CERTIFICATE REQUEST-----\n<base64 DER>\n-----END CERTIFICATE REQUEST-----\n',
  })
  csr!: string;
}

export class CertificateResponseDto {
  @ApiProperty({
    description: 'PEM: the leaf, then any intermediates. No root',
    example: '-----BEGIN CERTIFICATE-----\n<leaf>\n-----END CERTIFICATE-----\n',
  })
  certificate!: string;

  @ApiProperty({
    description: 'Nonzero 128-bit serial, lowercase hex without leading zeros',
    example: '1a2b3c4d5e6f708192a3b4c5d6e7f809',
  })
  serialNumber!: string;

  @ApiProperty({ example: '2026-11-05T18:25:00.000Z' })
  notBefore!: Date;

  @ApiProperty({ example: '2027-02-03T18:30:00.000Z' })
  notAfter!: Date;
}

export class EnvelopeDeliveryResponse {
  @ApiProperty({
    format: 'uuid',
    description:
      "The engine's `requestId` echoed back unchanged, or a gateway UUID when it sent none",
  })
  requestId!: string;

  @ApiProperty({
    enum: ['APPROVED', 'SUPERSEDED'],
    description:
      'APPROVED for the current key version, SUPERSEDED for an older one (decrypt only)',
  })
  status!: 'APPROVED' | 'SUPERSEDED';

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description:
      'The KMS-signed envelope, exactly as the KMS returned it. The engine verifies its signature, so no value in it ever changes (docs/envelope-signing.md)',
  })
  envelope!: Record<string, unknown>;
}

export class OperationResultResponse {
  @ApiProperty({ format: 'uuid' })
  requestId!: string;
}

// What every engine route can answer besides its own responses. `auth` says
// which credentials the route takes.
export const EngineRoute = (auth: 'session' | 'certificate' | 'both') =>
  applyDecorators(
    ApiSecurity(
      auth === 'session'
        ? { [SESSION_SCHEME]: [] }
        : auth === 'certificate'
          ? { [CERTIFICATE_SCHEME]: [] }
          : { [SESSION_SCHEME]: [], [CERTIFICATE_SCHEME]: [] },
    ),
    ApiBadRequestResponse({ description: 'Validation failed' }),
    ...(auth === 'certificate'
      ? []
      : [ApiUnauthorizedResponse({ description: 'No valid session' })]),
    ...(auth === 'session'
      ? []
      : [
          ApiResponse({
            status: 495,
            description:
              'The device certificate is missing, untrusted, expired, revoked or retired: enrol again with a session and a new key',
          }),
        ]),
    ApiPayloadTooLargeResponse({ description: 'The body is over 8 KB' }),
    ApiResponse({
      status: 429,
      description:
        'Too many requests from this device or IP. Wait for `Retry-After`',
      headers: RETRY_AFTER,
    }),
    ApiResponse({
      status: 503,
      description:
        'Something the gateway needs is unavailable (Redis, the database or the KMS), or, on encrypt, the envelope for the current key is still being created. Wait for `Retry-After` when it is sent',
      headers: RETRY_AFTER,
    }),
  );
