import {
  ApiProperty,
  ApiPropertyOptional,
  IntersectionType,
} from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateBy,
  ValidateIf,
} from 'class-validator';
import { PHONE_NUMBER_PATTERN, PHONE_NUMBER_RULE } from './phone-number.js';
import {
  isProfileImageUrl,
  PROFILE_IMAGE_MAX_LENGTH,
  PROFILE_IMAGE_RULE,
} from '../lib/profile-image.js';
import { AccountTypeSummary } from './account-type.dto.js';

export const NAME_MAX_LENGTH = 100;

export class ProfileResponse {
  @ApiProperty({ example: 'y7GQvKJgV0mOa6vS1kq0nZ3d' })
  id!: string;

  @ApiProperty({ example: 'Ada Lovelace' })
  name!: string;

  @ApiProperty({ example: 'ada@cipherion.com' })
  email!: string;

  @ApiProperty({ example: true })
  emailVerified!: boolean;

  @ApiProperty({
    type: 'string',
    nullable: true,
    description:
      'A link to the profile image, which the frontend loads. The gateway never fetches it',
    example: 'https://cdn.example.com/avatars/ada.png',
  })
  image!: string | null;

  @ApiProperty({ example: '2026-11-03T06:36:46.000Z' })
  createdAt!: Date;
}

export class ContactSummary {
  @ApiProperty({
    type: 'string',
    nullable: true,
    description:
      'In international format. Not needed for the free plan; required before billing details or subscribing. Null: none given',
    example: '+919876543210',
  })
  phoneNumber!: string | null;
}

// The profile from GET and PATCH /dashboard/profile. /workspace returns the
// account type once at its top level instead, so it keeps ProfileResponse.
export class ProfileWithAccountResponse extends IntersectionType(
  ProfileResponse,
  AccountTypeSummary,
  ContactSummary,
) {}

export function toProfileResponse({
  id,
  name,
  email,
  emailVerified,
  image,
  createdAt,
}: Omit<ProfileResponse, 'image'> & {
  image?: string | null;
}): ProfileResponse {
  return { id, name, email, emailVerified, image: image ?? null, createdAt };
}

// Email and password are changed through Better Auth's own endpoints
// (/api/v1/auth/change-email, /api/v1/auth/change-password), not here.
export class UpdateProfileDto {
  @ApiPropertyOptional({ maxLength: NAME_MAX_LENGTH, example: 'Ada Lovelace' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(NAME_MAX_LENGTH)
  name?: string;

  @ApiPropertyOptional({
    type: 'string',
    nullable: true,
    maxLength: PROFILE_IMAGE_MAX_LENGTH,
    description:
      'An https link to the profile image, or null to remove it. Leave it out to keep the current one',
    example: 'https://cdn.example.com/avatars/ada.png',
  })
  // null is allowed here (it removes the image), so ValidateIf, not IsOptional.
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @ValidateBy({
    name: 'isProfileImageUrl',
    validator: {
      validate: isProfileImageUrl,
      defaultMessage: () => PROFILE_IMAGE_RULE,
    },
  })
  image?: string | null;

  @ApiPropertyOptional({
    type: 'string',
    nullable: true,
    pattern: PHONE_NUMBER_PATTERN.source,
    description:
      'In international format, or null to remove it. Leave it out to keep the current one. Required before paying for a plan',
    example: '+919876543210',
  })
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsString()
  @Matches(PHONE_NUMBER_PATTERN, { message: PHONE_NUMBER_RULE })
  phoneNumber?: string | null;
}
