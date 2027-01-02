import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ACCESS_REFUSAL_REASONS,
  type AccessRefusalReasonValue,
} from '../cipseq/access-refusals.dto.js';
import {
  DEVICE_OS_VALUES,
  type DeviceOs,
  DeviceResponse,
  GROUP_DEVICE_STATUSES,
  type GroupDeviceStatus,
} from '../cipseq/devices.dto.js';
import { GroupMemberResponse, GroupResponse } from '../cipseq/groups.dto.js';
import { InvitationResponse } from '../cipseq/invitations.dto.js';
import { PlanLimitsResponse } from '../cipseq/plan-limits.dto.js';
import { ProjectResponse } from '../cipseq/projects.dto.js';
import { AccountTypeSummary } from '../dashboard/account-type.dto.js';
import { ProfileResponse } from '../dashboard/profile.dto.js';
import { SettingsResponse } from '../dashboard/settings.dto.js';
import type {
  EnvelopeJobFailure,
  EnvelopeJobKind,
} from '../generated/cipseq/enums.js';

export class WorkspaceMember extends GroupMemberResponse {
  @ApiProperty({
    type: 'string',
    nullable: true,
    description: 'Null if the account no longer exists',
    example: 'Ada Lovelace',
  })
  name!: string | null;

  @ApiProperty({
    type: 'string',
    nullable: true,
    description: 'Null if the account no longer exists',
    example: 'ada@cipherion.com',
  })
  email!: string | null;

  @ApiProperty({
    type: 'string',
    nullable: true,
    description:
      'A link to their profile image, which the frontend loads. Null if they have none',
    example: 'https://cdn.example.com/avatars/ada.png',
  })
  image!: string | null;
}

export class WorkspaceGroupDevice {
  @ApiProperty({ example: 'dvc_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' })
  deviceId!: string;

  @ApiProperty({ type: 'string', nullable: true, example: 'Work laptop' })
  name!: string | null;

  @ApiProperty({
    enum: DEVICE_OS_VALUES,
    nullable: true,
    description: 'Null if the device registered without it',
    example: 'WINDOWS',
  })
  os!: DeviceOs | null;

  @ApiProperty({ example: 'y7GQvKJgV0mOa6vS1kq0nZ3d' })
  userId!: string;

  @ApiProperty({ enum: GROUP_DEVICE_STATUSES, example: 'APPROVED' })
  status!: GroupDeviceStatus;

  @ApiProperty({
    type: Date,
    nullable: true,
    description: 'When the project admin approved it. Null while pending',
    example: '2026-11-06T06:36:46.000Z',
  })
  approvedAt!: Date | null;

  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: 'Null until the device has an envelope for this group',
    example: 1,
  })
  latestEnvelopeVersion!: number | null;
}

export class WorkspaceGroup extends GroupResponse {
  @ApiProperty({ type: [WorkspaceMember] })
  members!: WorkspaceMember[];

  @ApiProperty({
    type: [InvitationResponse],
    description:
      'Open invitations. Empty unless the user is the project admin or an acting admin',
  })
  pendingInvitations!: InvitationResponse[];

  @ApiProperty({
    type: [WorkspaceGroupDevice],
    description:
      'Devices with an open approval. Empty unless the user is the project admin or an acting admin. Never includes an envelope',
  })
  devices!: WorkspaceGroupDevice[];
}

export class WorkspaceProject extends ProjectResponse {
  @ApiProperty({
    type: [WorkspaceGroup],
    description:
      'The project admin gets every group, anyone else only the groups they belong to',
  })
  groups!: WorkspaceGroup[];
}

export class WorkspaceDeviceGroup {
  @ApiProperty({ format: 'uuid' })
  projectId!: string;

  @ApiProperty({ format: 'uuid' })
  groupId!: string;

  @ApiProperty({ example: 'Finance' })
  groupName!: string;

  @ApiProperty({ enum: GROUP_DEVICE_STATUSES, example: 'APPROVED' })
  status!: GroupDeviceStatus;

  @ApiProperty({
    type: Date,
    nullable: true,
    description:
      'When the project admin approved it for this group. Null if it was never approved (pending, rejected, or revoked while pending)',
    example: '2026-11-06T06:36:46.000Z',
  })
  approvedAt!: Date | null;

  @ApiProperty({
    type: Date,
    nullable: true,
    description:
      'When its access to this group was revoked. Null unless status is REVOKED',
    example: null,
  })
  revokedAt!: Date | null;
}

export const DEVICE_CERTIFICATE_STATES = [
  'ACTIVE',
  'SUPERSEDED',
  'REVOKED',
  'EXPIRED',
] as const;
export type DeviceCertificateState = (typeof DEVICE_CERTIFICATE_STATES)[number];

export class WorkspaceDeviceCertificate {
  @ApiProperty({ example: '1a2b3c4d5e6f708192a3b4c5d6e7f809' })
  serialNumber!: string;

  @ApiProperty({ example: '2027-02-03T18:30:00.000Z' })
  notAfter!: Date;

  @ApiProperty({
    enum: DEVICE_CERTIFICATE_STATES,
    description: 'SUPERSEDED keeps working for 24 hours after a renewal',
  })
  state!: DeviceCertificateState;
}

export class WorkspaceDevice extends DeviceResponse {
  @ApiProperty({
    type: Date,
    nullable: true,
    description:
      'When the device was revoked everywhere. Null unless status is REVOKED',
    example: null,
  })
  revokedAt!: Date | null;

  @ApiProperty({ type: [WorkspaceDeviceGroup] })
  groups!: WorkspaceDeviceGroup[];

  @ApiProperty({
    type: WorkspaceDeviceCertificate,
    nullable: true,
    description:
      "The device's latest certificate, or null if it never enrolled. Never includes a private key: the gateway holds none",
  })
  certificate!: WorkspaceDeviceCertificate | null;
}

export const NOTIFICATION_TYPES = [
  'INVITATION_RECEIVED',
  'INVITATION_APPROVAL',
  'DEVICE_APPROVAL',
  'DEVICE_CERTIFICATE_ISSUED',
  'ENVELOPES_IN_PROGRESS',
  'ENVELOPES_COMPLETED',
  'ENVELOPES_MISSING',
  // A device CipSeQ knows was refused: one not approved for the group, or a
  // removed or lost device used again.
  'ACCESS_REFUSED',
  // A device in one of the user's groups was reported lost, before any attempt.
  'DEVICE_LOST',
  // Project admin only: a device that had this group's key was lost, revoked or
  // deleted, or its user removed or left.
  'KEY_ROTATION_RECOMMENDED',
  // The current Terms and Conditions aren't accepted yet (src/terms/terms.ts).
  'TERMS_ACCEPTANCE_REQUIRED',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

// Why KEY_ROTATION_RECOMMENDED was raised. DEVICE_LOST comes from the device's
// owner reporting it lost; the rest from src/cipseq/revocations.ts.
export const ROTATION_REASONS = [
  'DEVICE_LOST',
  'DEVICE_REVOKED',
  'DEVICE_DELETED',
  'MEMBER_REMOVED',
  'MEMBER_LEFT',
] as const;
export type RotationReasonValue = (typeof ROTATION_REASONS)[number];

const NULL_IF_GONE = 'Null if the account no longer exists';

export class WorkspaceNotificationGroup {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Finance' })
  name!: string;
}

// Something for the signed-in user to act on. The id is the invitation, request,
// device or group the notification is about.
export class WorkspaceNotification {
  @ApiProperty({ enum: NOTIFICATION_TYPES })
  type!: NotificationType;

  @ApiProperty()
  id!: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Not on DEVICE_CERTIFICATE_ISSUED (a device has no one project), nor on an ACCESS_REFUSED about your own removed device',
  })
  projectId?: string;

  @ApiPropertyOptional({
    example: 'Payments',
    description:
      'Not on DEVICE_CERTIFICATE_ISSUED, nor on an ACCESS_REFUSED about your own removed device',
  })
  projectName?: string;

  @ApiPropertyOptional({
    enum: ['ENROL', 'RENEW'],
    description: 'DEVICE_CERTIFICATE_ISSUED only: how it was issued',
  })
  certificateOperation?: 'ENROL' | 'RENEW';

  @ApiPropertyOptional({
    description: 'DEVICE_CERTIFICATE_ISSUED only',
  })
  serialNumber?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Not on DEVICE_APPROVAL or DEVICE_CERTIFICATE_ISSUED, nor on an ACCESS_REFUSED about your own removed device',
  })
  groupId?: string;

  @ApiPropertyOptional({
    example: 'Finance',
    description:
      'Not on DEVICE_APPROVAL or DEVICE_CERTIFICATE_ISSUED, nor on an ACCESS_REFUSED about your own removed device',
  })
  groupName?: string;

  @ApiProperty({ example: '2026-11-05T06:36:46.000Z' })
  createdAt!: Date;

  @ApiPropertyOptional({
    type: [WorkspaceNotificationGroup],
    description: 'DEVICE_APPROVAL only: the groups the device is waiting for',
  })
  groups?: WorkspaceNotificationGroup[];

  @ApiPropertyOptional({
    description:
      'DEVICE_APPROVAL, DEVICE_CERTIFICATE_ISSUED, ACCESS_REFUSED, DEVICE_LOST and KEY_ROTATION_RECOMMENDED',
  })
  deviceId?: string;

  @ApiPropertyOptional({
    type: 'string',
    nullable: true,
    description:
      'DEVICE_APPROVAL, DEVICE_CERTIFICATE_ISSUED, ACCESS_REFUSED, DEVICE_LOST and KEY_ROTATION_RECOMMENDED',
  })
  deviceName?: string | null;

  @ApiPropertyOptional({
    type: 'string',
    nullable: true,
    description: `DEVICE_APPROVAL, ACCESS_REFUSED, DEVICE_LOST and KEY_ROTATION_RECOMMENDED: the device's user. ${NULL_IF_GONE}`,
  })
  deviceUserName?: string | null;

  @ApiPropertyOptional({
    type: 'integer',
    description:
      'ENVELOPES_IN_PROGRESS and ENVELOPES_MISSING: the envelopes still to create',
  })
  missingCount?: number;

  @ApiPropertyOptional({
    enum: ['ROTATION', 'APPROVAL', 'RENEWAL'],
    description:
      "What started the job, on the ENVELOPES_ types. A renewal keeps the kind of the job it resumes. Not on ENVELOPES_MISSING if the job didn't get to record itself",
  })
  jobKind?: EnvelopeJobKind;

  @ApiPropertyOptional({
    enum: ['WRONG_PASSPHRASE', 'KMS_UNAVAILABLE', 'INTERRUPTED'],
    description:
      'ENVELOPES_MISSING only: why it stopped. The project admin resumes it by entering the passphrase on the renew route',
  })
  failureReason?: EnvelopeJobFailure;

  @ApiPropertyOptional({
    type: 'integer',
    description:
      'ENVELOPES_COMPLETED only: the envelopes missing when the job started',
  })
  envelopeCount?: number;

  @ApiPropertyOptional({
    type: 'string',
    nullable: true,
    description: `Invitations only. ${NULL_IF_GONE}`,
  })
  invitedByName?: string | null;

  @ApiPropertyOptional({ description: 'INVITATION_APPROVAL only' })
  inviteeEmail?: string;

  @ApiPropertyOptional({
    enum: ACCESS_REFUSAL_REASONS,
    description:
      'ACCESS_REFUSED and DEVICE_LOST: NOT_APPROVED_FOR_GROUP, DEVICE_REMOVED (a revoked or deleted device used again) or DEVICE_LOST',
  })
  refusalReason?: AccessRefusalReasonValue;

  @ApiPropertyOptional({
    enum: DEVICE_OS_VALUES,
    nullable: true,
    description: 'ACCESS_REFUSED, DEVICE_LOST and KEY_ROTATION_RECOMMENDED',
  })
  deviceOs?: DeviceOs | null;

  @ApiPropertyOptional({
    type: 'integer',
    description:
      'ACCESS_REFUSED only: refused attempts since the alert was opened. Dismissing it starts a new count',
  })
  attemptCount?: number;

  @ApiPropertyOptional({
    description: 'ACCESS_REFUSED only: the latest attempt',
  })
  lastAttemptAt?: Date;

  @ApiPropertyOptional({
    type: 'integer',
    description:
      "KEY_ROTATION_RECOMMENDED only: the newest key version the device had. Rotating the group's key past it clears the recommendation",
  })
  keyVersion?: number;

  @ApiPropertyOptional({
    enum: ROTATION_REASONS,
    description:
      'KEY_ROTATION_RECOMMENDED only: why. DEVICE_LOST: its owner reported it lost. DEVICE_REVOKED: revoked from the group, the project or everywhere. DEVICE_DELETED: its owner deleted it. MEMBER_REMOVED: its user was removed from the group or the project. MEMBER_LEFT: its user left the group. `createdAt` is when it happened',
  })
  rotationReason?: RotationReasonValue;

  @ApiPropertyOptional({
    example: '2026-12',
    description:
      'TERMS_ACCEPTANCE_REQUIRED only: the version label. `id` is the version to accept, `createdAt` when it was published',
  })
  termsVersion?: string;

  @ApiPropertyOptional({
    description:
      'TERMS_ACCEPTANCE_REQUIRED only: after this, until accepted, every signed-in route but the workspace and the terms routes answers 403 TERMS_NOT_ACCEPTED. For an account created after the version was published, its creation time',
  })
  acceptBy?: Date;
}

export class WorkspaceAccount extends AccountTypeSummary {
  @ApiProperty({
    type: PlanLimitsResponse,
    description:
      'The plan whose limits apply (a paid tier, or the free plan) and what is used of them, so the client can disable actions before they are refused with 403 PLAN_LIMIT_REACHED',
  })
  limits!: PlanLimitsResponse;
}

export class WorkspaceResponse {
  @ApiProperty({ type: ProfileResponse })
  profile!: ProfileResponse;

  @ApiProperty({ type: SettingsResponse })
  settings!: SettingsResponse;

  @ApiProperty({
    type: WorkspaceAccount,
    description:
      'INDIVIDUAL or COMPANY, with the company name (both null until the user chooses through PUT /dashboard/account-type), and the plan limits.',
  })
  account!: WorkspaceAccount;

  @ApiProperty({ type: [WorkspaceProject] })
  projects!: WorkspaceProject[];

  @ApiProperty({
    type: [WorkspaceDevice],
    description: "The signed-in user's devices and their status per group",
  })
  devices!: WorkspaceDevice[];

  @ApiProperty({ type: [WorkspaceNotification] })
  notifications!: WorkspaceNotification[];
}
