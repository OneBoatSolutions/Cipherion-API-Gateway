import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

// GET /admin/users (src/admin/user-list.ts).

export const USER_SORTS = ['createdAt', 'name', 'email'] as const;
export type UserSort = (typeof USER_SORTS)[number];
export const SORT_ORDERS = ['asc', 'desc'] as const;
export type SortOrder = (typeof SORT_ORDERS)[number];
export const ACCOUNT_TYPE_FILTERS = ['INDIVIDUAL', 'COMPANY', 'NONE'] as const;
export type AccountTypeFilter = (typeof ACCOUNT_TYPE_FILTERS)[number];

export const DEFAULT_USER_PAGE = 25;
export const MAX_USER_PAGE = 100;

const toBoolean = ({ value }: { value: unknown }) =>
  value === 'true' ? true : value === 'false' ? false : value;

export class UserListQuery {
  @ApiPropertyOptional({
    maxLength: 100,
    description:
      'Part of the name or email, any case. An exact user id matches too',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @ApiPropertyOptional({
    example: 'free',
    description:
      '`free`, `master`, or a tier code from `GET /admin/billing/plans`. The plan whose limits apply now, as in the profile',
  })
  @IsOptional()
  @Matches(/^[a-z0-9][a-z0-9_-]{0,39}$/)
  plan?: string;

  @ApiPropertyOptional({
    enum: ACCOUNT_TYPE_FILTERS,
    description: '`NONE`: the account type isn’t chosen yet',
  })
  @IsOptional()
  @IsIn(ACCOUNT_TYPE_FILTERS)
  accountType?: AccountTypeFilter;

  @ApiPropertyOptional({ description: 'Whether the email is verified' })
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  verified?: boolean;

  @ApiPropertyOptional({ enum: USER_SORTS, default: 'createdAt' })
  @IsOptional()
  @IsIn(USER_SORTS)
  sort?: UserSort;

  @ApiPropertyOptional({
    enum: SORT_ORDERS,
    description: 'Default `desc` for `createdAt` (newest first), else `asc`',
  })
  @IsOptional()
  @IsIn(SORT_ORDERS)
  order?: SortOrder;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: MAX_USER_PAGE,
    default: DEFAULT_USER_PAGE,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_USER_PAGE)
  limit?: number;

  @ApiPropertyOptional({
    description:
      'The `nextCursor` of the previous page, with the same `sort` and `order`. Leave it out for the first page',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  cursor?: string;
}

class UserListPlan {
  @ApiProperty({
    example: 'free',
    description: '`free`, `master` or a tier code',
  })
  code!: string;

  @ApiProperty({ example: 'Free' })
  name!: string;
}

export class UserListItem {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({ format: 'email' })
  email!: string;

  @ApiProperty()
  emailVerified!: boolean;

  @ApiProperty({ description: 'When they signed up' })
  createdAt!: Date;

  @ApiProperty({
    enum: ['INDIVIDUAL', 'COMPANY'],
    nullable: true,
    description: 'Null until chosen',
  })
  accountType!: 'INDIVIDUAL' | 'COMPANY' | null;

  @ApiProperty({ type: String, nullable: true })
  companyName!: string | null;

  @ApiProperty()
  master!: boolean;

  @ApiProperty({ type: UserListPlan })
  plan!: UserListPlan;

  @ApiProperty({
    type: Date,
    nullable: true,
    description: 'When their newest stored session began',
  })
  lastSignInAt!: Date | null;

  @ApiProperty({
    type: 'integer',
    description: 'Projects they administer, archived ones included',
  })
  projectsAdministered!: number;

  @ApiProperty({
    type: 'integer',
    description: 'Active devices (not revoked or deleted)',
  })
  devices!: number;
}

export class UserListResponse {
  @ApiProperty({ type: [UserListItem] })
  users!: UserListItem[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Pass as `cursor` for the next page; null on the last one',
  })
  nextCursor!: string | null;

  @ApiProperty({
    type: 'integer',
    nullable: true,
    description:
      'Users matching the search and filters. On the first page only (no `cursor`); null on later pages',
  })
  total!: number | null;
}
