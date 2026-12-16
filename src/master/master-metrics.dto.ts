import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsISO8601, ValidateIf } from 'class-validator';
import { isSent } from '../cipseq/projects.dto.js';

export class MasterMetricsCounts {
  @ApiProperty({ description: 'Envelopes delivered for encryption' })
  encryptions!: number;

  @ApiProperty({ description: 'Envelopes delivered for decryption' })
  decryptions!: number;

  @ApiProperty({ description: 'Accounts signed up' })
  accountsCreated!: number;

  @ApiProperty({
    description:
      'Accounts deleted. Always 0 until deleting an account is possible',
  })
  accountsDeleted!: number;

  @ApiProperty({
    description: 'Projects created, including ones deleted since',
  })
  projectsCreated!: number;

  @ApiProperty({
    description:
      'Times a project was archived (one per archive, counted since archiving was added)',
  })
  projectsArchived!: number;

  @ApiProperty({
    description:
      'Projects permanently deleted. Before archiving was added, "deleted" meant archived; those are no longer counted here',
  })
  projectsDeleted!: number;

  @ApiProperty({ description: 'Groups created, including ones deleted since' })
  groupsCreated!: number;

  @ApiProperty({
    description:
      'Times a group was archived (one per archive, counted since archiving was added)',
  })
  groupsArchived!: number;

  @ApiProperty({
    description:
      'Groups permanently deleted, on their own or with their project',
  })
  groupsDeleted!: number;

  @ApiProperty({
    description: 'Devices registered, including ones revoked since',
  })
  devicesRegistered!: number;

  @ApiProperty({
    description:
      'Members revoked from a group or from a whole project (one per revocation)',
  })
  membersRevoked!: number;

  @ApiProperty({
    description:
      'Devices revoked from a group, from a project, or everywhere by their user (one per revocation)',
  })
  devicesRevoked!: number;
}

export class MasterMetricsBucket extends MasterMetricsCounts {
  @ApiProperty({ example: '2026-11-12T00:00:00.000Z' })
  start!: Date;

  @ApiProperty({
    description: 'Exclusive. The current bucket is partial',
    example: '2026-11-12T06:00:00.000Z',
  })
  end!: Date;
}

class ApiCallsByArea {
  @ApiProperty({ description: 'CipSeq routes and /workspace' })
  cipseq!: number;
  @ApiProperty()
  dashboard!: number;
  @ApiProperty({ description: 'Sign-up, sign-in and the other /auth routes' })
  auth!: number;
  @ApiProperty({
    description: 'Master routes (admin keys), not the metrics routes',
  })
  master!: number;
  @ApiProperty()
  other!: number;
}

class ApiCalls {
  @ApiProperty({
    description:
      'Requests to the main API, except the greeting, /health, /ready, the API docs, the metrics routes, CORS preflights and requests for no route. Counted since the request counter was deployed',
  })
  total!: number;
  @ApiProperty({ type: ApiCallsByArea })
  byArea!: ApiCallsByArea;
  @ApiProperty({
    description:
      'Requests for no route (mostly scanners), not included in `total`',
  })
  unmatched!: number;
}

class EngineCallsByCall {
  @ApiProperty({ description: 'Device registrations by the engine' })
  register!: number;
  @ApiProperty({ description: 'Certificate enrolments' })
  enrol!: number;
  @ApiProperty({ description: 'Certificate renewals' })
  renew!: number;
  @ApiProperty({ description: 'Encrypt fetches, refused ones included' })
  encrypt!: number;
  @ApiProperty({ description: 'Decrypt fetches, refused ones included' })
  decrypt!: number;
  @ApiProperty({ description: 'Operation result reports' })
  result!: number;
  @ApiProperty({ description: 'Requests for no route on the engine port' })
  other!: number;
}

class EngineCalls {
  @ApiProperty({ description: 'Every request on the engine port' })
  total!: number;
  @ApiProperty({ type: EngineCallsByCall })
  byCall!: EngineCallsByCall;
}

class OutcomeCountsDto {
  @ApiProperty()
  succeeded!: number;
  @ApiProperty()
  failed!: number;
  @ApiProperty({
    description: 'No result reported 10 minutes after the fetch',
  })
  unknown!: number;
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'succeeded / (succeeded + failed + unknown), 0 to 1 with 4 decimals; null with none. Results still due and operations from engines that report none are left out',
  })
  rate!: number | null;
}

class SuccessRates {
  @ApiProperty({ type: OutcomeCountsDto })
  encrypt!: OutcomeCountsDto;
  @ApiProperty({ type: OutcomeCountsDto })
  decrypt!: OutcomeCountsDto;
}

class EngineErrorDto {
  @ApiProperty({ enum: ['ENCRYPT', 'DECRYPT'] })
  operation!: 'ENCRYPT' | 'DECRYPT';
  @ApiProperty({
    description: 'As reported by the engine; "(none)" when it sent none',
  })
  code!: string;
  @ApiProperty()
  count!: number;
}

class EngineErrors {
  @ApiProperty({ description: 'Distinct operation and code pairs' })
  distinct!: number;
  @ApiProperty({ type: [EngineErrorDto], description: 'Most frequent first' })
  items!: EngineErrorDto[];
}

class GatewayErrorDto {
  @ApiProperty({ enum: ['MAIN', 'ENGINE'] })
  listener!: 'MAIN' | 'ENGINE';
  @ApiProperty()
  method!: string;
  @ApiProperty({ example: '/api/v1/cipseq/crypto/decrypt' })
  route!: string;
  @ApiProperty({ example: 404 })
  status!: number;
  @ApiProperty()
  count!: number;
}

class GatewayErrors {
  @ApiProperty({ description: 'Distinct route and status pairs' })
  distinct!: number;
  @ApiProperty({ type: [GatewayErrorDto], description: 'Most frequent first' })
  items!: GatewayErrorDto[];
}

class Errors {
  @ApiProperty({
    type: EngineErrors,
    description:
      'Failed encrypts and decrypts, by the code the engine reported',
  })
  engine!: EngineErrors;
  @ApiProperty({
    type: GatewayErrors,
    description: 'Gateway answers with a status of 400 or more, by route',
  })
  gateway!: GatewayErrors;
}

class OsLatency {
  @ApiProperty({
    example: 'WINDOWS',
    description: "The device's OS; UNKNOWN when it never sent one",
  })
  os!: string;
  @ApiProperty({ enum: ['ENCRYPT', 'DECRYPT'] })
  operation!: 'ENCRYPT' | 'DECRYPT';
  @ApiProperty()
  operations!: number;
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Average duration in ms, as reported by the engine, over the operations that reported one',
  })
  avgMs!: number | null;
}

class OsBytes {
  @ApiProperty({ example: 'WINDOWS' })
  os!: string;
  @ApiProperty({ enum: ['ENCRYPT', 'DECRYPT'] })
  operation!: 'ENCRYPT' | 'DECRYPT';
  @ApiProperty({ description: 'Plaintext bytes, as reported by the engine' })
  bytes!: number;
}

class LeaderboardRowDto {
  @ApiProperty()
  userId!: string;
  @ApiProperty({ type: String, nullable: true })
  name!: string | null;
  @ApiProperty({ type: String, nullable: true })
  email!: string | null;
  @ApiProperty({
    example: 'FREE',
    description:
      "The user's plan when the figures were taken, upper-case: `MASTER`, `FREE`, or a paid tier's code (such as `PRO`). `userId` opens their profile: `GET /master/users/{userId}` or `GET /admin/users/{userId}`",
  })
  plan!: string;
  @ApiProperty({ description: 'Encrypts and decrypts in the period' })
  operations!: number;
  @ApiProperty({ type: Number, nullable: true })
  successRate!: number | null;
  @ApiProperty()
  bytesEncrypted!: number;
  @ApiProperty()
  bytesDecrypted!: number;
  @ApiProperty({ type: Number, nullable: true })
  avgEncryptMs!: number | null;
  @ApiProperty({ type: Number, nullable: true })
  avgDecryptMs!: number | null;
  @ApiProperty({
    description:
      'Live projects they administer or are in a group of, as of now',
  })
  projects!: number;
  @ApiProperty({ description: 'Their last operation in the period' })
  lastOperationAt!: Date;
}

class EndpointDto {
  @ApiProperty({ enum: ['MAIN', 'ENGINE'] })
  listener!: 'MAIN' | 'ENGINE';
  @ApiProperty()
  method!: string;
  @ApiProperty({ example: '/api/v1/workspace' })
  route!: string;
  @ApiProperty()
  count!: number;
  @ApiProperty({ description: "Average of the gateway's own handling time" })
  avgMs!: number;
}

class ActivityDto {
  @ApiProperty({ description: 'An operation in the 14 days before the end' })
  active!: number;
  @ApiProperty({ description: 'Operations, but none in those 14 days' })
  inactive!: number;
  @ApiProperty({ description: 'No operation ever, up to the end' })
  never!: number;
}

export class MasterMetricsPeriod {
  @ApiProperty({ description: 'Start of the first bucket (UTC)' })
  start!: Date;

  @ApiProperty({ description: 'End of the last bucket (UTC), exclusive' })
  end!: Date;

  @ApiProperty({
    type: MasterMetricsCounts,
    description: 'The sum of `series`',
  })
  totals!: MasterMetricsCounts;

  @ApiProperty({
    type: [MasterMetricsBucket],
    description: 'Oldest first. Every bucket is present, empty ones as 0',
  })
  series!: MasterMetricsBucket[];

  @ApiProperty({ type: ApiCalls })
  apiCalls!: ApiCalls;

  @ApiProperty({
    type: EngineCalls,
    description: 'Counted since the request counter was deployed',
  })
  engineCalls!: EngineCalls;

  @ApiProperty({ type: SuccessRates })
  successRate!: SuccessRates;

  @ApiProperty({ type: Errors })
  errors!: Errors;

  @ApiProperty({ type: [OsLatency] })
  latencyByOs!: OsLatency[];

  @ApiProperty({ type: [OsBytes] })
  bytesByOs!: OsBytes[];

  @ApiProperty({
    type: [LeaderboardRowDto],
    description: 'The 100 users with the most operations in the period',
  })
  leaderboard!: LeaderboardRowDto[];

  @ApiProperty({
    type: [EndpointDto],
    description:
      'The 10 most called routes on both ports, with the same exclusions as `apiCalls`',
  })
  topEndpoints!: EndpointDto[];

  @ApiProperty({
    type: ActivityDto,
    description: 'Accounts that existed at the end of the period',
  })
  users!: ActivityDto;

  @ApiProperty({
    type: ActivityDto,
    description: 'Projects that existed, not deleted, at the end of the period',
  })
  projects!: ActivityDto;
}

export class MasterMetricsPeriods {
  @ApiProperty({
    type: MasterMetricsPeriod,
    description: 'Since UTC midnight, in 4 buckets of 6 hours',
  })
  today!: MasterMetricsPeriod;

  @ApiProperty({
    type: MasterMetricsPeriod,
    description: 'The last 7 days including today, one bucket per day',
  })
  week!: MasterMetricsPeriod;

  @ApiProperty({
    type: MasterMetricsPeriod,
    description:
      'The last 4 weeks (28 days) including today, one bucket per 7 days',
  })
  month!: MasterMetricsPeriod;

  @ApiProperty({
    type: MasterMetricsPeriod,
    description:
      'The last 12 calendar months including this one, one bucket per month',
  })
  year!: MasterMetricsPeriod;
}

export class MasterMetricsResponse {
  @ApiProperty({
    description:
      'When the snapshot was taken: just after 00:00, 06:00, 12:00 or 18:00 UTC, or at the last restart',
    example: '2026-11-12T06:00:05.000Z',
  })
  generatedAt!: Date;

  @ApiProperty({ type: MasterMetricsPeriods })
  periods!: MasterMetricsPeriods;
}

export class MasterMetricsRangeQuery {
  @ApiPropertyOptional({
    description:
      'Start of a custom range (ISO 8601). With `to`, the range is computed live instead of served from the snapshot',
    example: '2026-01-01T00:00:00Z',
  })
  @ValidateIf(isSent)
  @IsISO8601({ strict: true })
  from?: string;

  @ApiPropertyOptional({
    description: 'End of a custom range, exclusive, no later than now',
    example: '2026-02-01T00:00:00Z',
  })
  @ValidateIf(isSent)
  @IsISO8601({ strict: true })
  to?: string;
}

export class MasterMetricsRangeResponse {
  @ApiProperty({ description: 'When this was computed' })
  generatedAt!: Date;

  @ApiProperty({
    type: MasterMetricsPeriod,
    description:
      'Buckets are UTC hours up to 2 days, days up to 92 days, then calendar months; the first and last can be partial',
  })
  range!: MasterMetricsPeriod;
}
