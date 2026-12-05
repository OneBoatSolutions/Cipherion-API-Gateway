import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsUUID, Length, Matches } from 'class-validator';

export const TERMS_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
export const TERMS_CONTENT_MAX = 200_000;

export class AcceptTermsDto {
  @ApiProperty({
    format: 'uuid',
    description:
      'The `id` from `GET /terms/current`: the version the user read. Only the current one can be accepted',
  })
  @IsUUID()
  termsVersionId!: string;
}

export class PublishTermsDto {
  @ApiProperty({
    description:
      'The label people see. 1 to 32 letters, digits or `. _ -`, starting with a letter or digit. Unique',
    pattern: TERMS_VERSION_PATTERN.source,
    example: '2026-12',
  })
  @IsString()
  @Matches(TERMS_VERSION_PATTERN)
  version!: string;

  @ApiProperty({
    description: `The full text, in Markdown, stored exactly as sent. 1 to ${TERMS_CONTENT_MAX} characters`,
    minLength: 1,
    maxLength: TERMS_CONTENT_MAX,
    example: '# Terms and Conditions\n\n1. …',
  })
  @IsString()
  @Length(1, TERMS_CONTENT_MAX)
  content!: string;
}

export class CurrentTermsResponse {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: '2026-12' })
  version!: string;

  @ApiProperty({ description: 'Markdown' })
  content!: string;

  @ApiProperty({
    description: 'Hex SHA-256 of `content` (UTF-8)',
    example: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  })
  contentSha256!: string;

  @ApiProperty()
  publishedAt!: Date;
}

export class TermsAcceptanceResponse {
  @ApiProperty({ format: 'uuid' })
  termsVersionId!: string;

  @ApiProperty({ example: '2026-12' })
  version!: string;

  @ApiProperty({
    description: 'When the user first accepted it. Accepting again keeps it',
  })
  acceptedAt!: Date;
}

export class TermsVersionSummary {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: '2026-12' })
  version!: string;

  @ApiProperty({ description: 'Hex SHA-256 of the content (UTF-8)' })
  contentSha256!: string;

  @ApiProperty()
  publishedAt!: Date;

  @ApiProperty({
    format: 'uuid',
    description: 'The admin API key that published it',
  })
  publishedByKeyId!: string;

  @ApiProperty({ type: 'integer', description: 'Users who accepted it' })
  acceptedCount!: number;
}

export class TermsVersionResponse extends TermsVersionSummary {
  @ApiProperty({ description: 'Markdown, exactly as published' })
  content!: string;
}

export class TermsVersionParams {
  @IsUUID()
  termsVersionId!: string;
}
