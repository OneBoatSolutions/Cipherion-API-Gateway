import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, Length, MaxLength, MinLength } from 'class-validator';

// Better Auth's longest accepted password.
const MAX_PASSWORD_LENGTH = 128;

export class PasswordDto {
  @ApiProperty({
    description: "The master account's password, checked again",
    format: 'password',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_PASSWORD_LENGTH)
  password!: string;
}

export class CreateAdminKeyDto extends PasswordDto {
  @ApiProperty({
    description: 'What the key is for, such as "Management dashboard"',
    minLength: 1,
    maxLength: 100,
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(1, 100)
  name!: string;
}

export class AdminKeyResponse {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({
    description: "The key's first characters, to tell keys apart",
    example: 'cip_admin_3fK9xQ',
  })
  keyPrefix!: string;

  @ApiProperty({ description: 'The master account that created it' })
  createdByUserId!: string;

  @ApiProperty()
  createdAt!: Date;

  @ApiProperty({
    type: Date,
    nullable: true,
    description: 'Accurate to a minute',
  })
  lastUsedAt!: Date | null;

  @ApiProperty({ type: Date, nullable: true })
  revokedAt!: Date | null;

  @ApiProperty({ type: String, nullable: true })
  revokedByUserId!: string | null;
}

export class CreatedAdminKeyResponse extends AdminKeyResponse {
  @ApiProperty({
    description:
      'The key. Shown only now: Cipherion keeps only its hash. Send it as `Authorization: Bearer <key>`',
    example: 'cip_admin_3fK9xQ…',
  })
  key!: string;
}
