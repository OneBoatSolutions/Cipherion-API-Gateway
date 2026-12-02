import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import type { GroupResponse, GroupRole } from './groups.dto.js';
import {
  findProjectForAdmin,
  findProjectForMember,
  type FindOptions,
  type ProjectRow,
} from './project-access.js';

export const GROUP_FIELDS = {
  id: true,
  projectId: true,
  name: true,
  description: true,
  createdAt: true,
  updatedAt: true,
  archivedAt: true,
  keys: { select: { currentGdekVersion: true } },
} as const;

export interface GroupRow {
  id: string;
  projectId: string;
  name: string;
  description: string;
  createdAt: Date;
  updatedAt: Date;
  archivedAt: Date | null;
  keys: { currentGdekVersion: number } | null;
}

// A group is created in one transaction with its keys, so they are always there.
export function currentGdekVersion(group: GroupRow): number {
  if (!group.keys) {
    throw new Error(`Group ${group.id} has no keys`);
  }
  return group.keys.currentGdekVersion;
}

export function toGroupResponse(
  group: GroupRow,
  role: GroupRole,
): GroupResponse {
  return {
    id: group.id,
    projectId: group.projectId,
    name: group.name,
    description: group.description,
    role,
    gdekVersion: currentGdekVersion(group),
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
    archivedAt: group.archivedAt,
  };
}

// Only the project admin changes a group. The project is checked first, so
// someone outside it gets 404 and a member gets 403 whether or not the group exists.
// With includeArchived, archived groups and groups of an archived project are
// found too (for archive, un-archive and delete), but never deleted ones.
export async function findGroupForAdmin(
  projectId: string,
  groupId: string,
  userId: string,
  options: FindOptions = {},
): Promise<{ project: ProjectRow; group: GroupRow }> {
  const project = await findProjectForAdmin(projectId, userId, options);
  const group = await cipseqPrisma.group.findFirst({
    where: options.includeArchived
      ? { id: groupId, projectId, deletedAt: null }
      : { id: groupId, projectId, archivedAt: null },
    select: GROUP_FIELDS,
  });
  if (!group) {
    throw new NotFoundException();
  }
  return { project, group };
}

export interface GroupAccess {
  project: ProjectRow;
  group: GroupRow;
  isProjectAdmin: boolean;
  isGroupAdmin: boolean;
}

// The project admin and the group's own members. Anyone else in the project gets
// 404, so they can't confirm that a group they aren't in exists.
export async function findGroupForMember(
  projectId: string,
  groupId: string,
  userId: string,
): Promise<GroupAccess> {
  const project = await findProjectForMember(projectId, userId);
  const group = await cipseqPrisma.group.findFirst({
    where: { id: groupId, projectId, archivedAt: null },
    select: {
      ...GROUP_FIELDS,
      members: { where: { userId }, select: { role: true } },
    },
  });
  const isProjectAdmin = project.adminUserId === userId;
  const member = group?.members[0];
  if (!group || (!isProjectAdmin && !member)) {
    throw new NotFoundException();
  }
  return {
    project,
    group,
    isProjectAdmin,
    isGroupAdmin: isProjectAdmin || member?.role === 'ACTING_ADMIN',
  };
}

// The project admin and acting admins.
export async function findGroupForGroupAdmin(
  projectId: string,
  groupId: string,
  userId: string,
): Promise<GroupAccess> {
  const access = await findGroupForMember(projectId, groupId, userId);
  if (!access.isGroupAdmin) {
    throw new ForbiddenException();
  }
  return access;
}
