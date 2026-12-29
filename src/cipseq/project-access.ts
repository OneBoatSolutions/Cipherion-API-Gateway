import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import type { ProjectResponse } from './projects.dto.js';

export const PROJECT_FIELDS = {
  id: true,
  name: true,
  description: true,
  adminUserId: true,
  createdAt: true,
  updatedAt: true,
  archivedAt: true,
  keys: { select: { currentKeyVersion: true } },
} as const;

export interface ProjectRow {
  id: string;
  name: string;
  description: string;
  adminUserId: string;
  createdAt: Date;
  updatedAt: Date;
  archivedAt: Date | null;
  keys: { currentKeyVersion: number | null } | null;
}

export function toProjectResponse(
  project: ProjectRow,
  userId: string,
): ProjectResponse {
  return {
    id: project.id,
    name: project.name,
    description: project.description,
    role: project.adminUserId === userId ? 'ADMIN' : 'MEMBER',
    keyVersion: project.keys?.currentKeyVersion ?? null,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    archivedAt: project.archivedAt,
  };
}

// A project has no direct members: it belongs to its admin and to whoever is in
// one of its live groups. Live means not archived; a deleted project is archived
// too.
export function projectsOf(userId: string) {
  return {
    archivedAt: null,
    OR: [
      { adminUserId: userId },
      { groups: { some: { archivedAt: null, members: { some: { userId } } } } },
    ],
  };
}

// Every project the user is a part of, newest first: the live ones, and with
// includeArchived also the archived ones they administer (never deleted ones).
//
// The same rule as projectsOf(), in two queries. As one, its OR can't use the
// indexes, so Postgres reads the whole project table; projectsOf() is for
// looking up one project by its id.
export async function listProjects(
  userId: string,
  { includeArchived = false }: FindOptions = {},
): Promise<ProjectRow[]> {
  const memberOf = await cipseqPrisma.group.findMany({
    where: { archivedAt: null, members: { some: { userId } } },
    select: { projectId: true },
  });
  const projectIds = [...new Set(memberOf.map(({ projectId }) => projectId))];
  return cipseqPrisma.project.findMany({
    where: {
      OR: [
        {
          adminUserId: userId,
          ...(includeArchived ? { deletedAt: null } : { archivedAt: null }),
        },
        { id: { in: projectIds }, archivedAt: null },
      ],
    },
    orderBy: { createdAt: 'desc' },
    select: PROJECT_FIELDS,
  });
}

// A project that doesn't exist, was deleted, or that the user isn't a part of all
// answer 404, so outsiders can't discover which projects exist.
export async function findProjectForMember(
  projectId: string,
  userId: string,
): Promise<ProjectRow> {
  const project = await cipseqPrisma.project.findFirst({
    where: { id: projectId, ...projectsOf(userId) },
    select: PROJECT_FIELDS,
  });
  if (!project) {
    throw new NotFoundException();
  }
  return project;
}

export interface FindOptions {
  // Also find an archived project, for archive, un-archive and delete. Only its
  // admin can: anyone else gets 404, so archived projects stay invisible to them.
  // A permanently deleted project is never found.
  includeArchived?: boolean;
}

export async function findProjectForAdmin(
  projectId: string,
  userId: string,
  { includeArchived = false }: FindOptions = {},
): Promise<ProjectRow> {
  const project = includeArchived
    ? await cipseqPrisma.project.findFirst({
        where: {
          id: projectId,
          deletedAt: null,
          OR: [{ adminUserId: userId }, projectsOf(userId)],
        },
        select: PROJECT_FIELDS,
      })
    : await findProjectForMember(projectId, userId);
  if (!project) {
    throw new NotFoundException();
  }
  if (project.adminUserId !== userId) {
    throw new ForbiddenException();
  }
  return project;
}
