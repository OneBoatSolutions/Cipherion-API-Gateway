import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import {
  ApiBadGatewayResponse,
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { kmsCall } from '../kms/kms-call.js';
import { cipseqPrisma } from '../lib/cipseq-prisma.js';
import { auditEvent } from './audit.js';
import { assertSameId, isUniqueViolation } from './cipseq-errors.js';
import { confirmsName, projectDeletionWrites } from './deletions.js';
import { isEnvelopeJobRunning } from './envelope-jobs.js';
import {
  findProjectForAdmin,
  findProjectForMember,
  PROJECT_FIELDS,
  projectsOf,
  toProjectResponse,
} from './project-access.js';
import {
  ConfirmNameDto,
  CreateProjectDto,
  InitializeProjectDto,
  ProjectResponse,
  RotateProjectDto,
  UpdateProjectDto,
} from './projects.dto.js';
import {
  assertMayRevokeMember,
  memberFromProjectWrites,
} from './revocations.js';
import { assertProjectAllowed, seatCheckAround } from './plan-limits.js';
import { withPassphraseAttempt } from './with-passphrase-attempt.js';
import { RateLimit } from '../lib/rate-limit.guard.js';

const FIRST_KEY_VERSION = 1;

@ApiTags('cipseq')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'No valid session' })
@Controller('cipseq/projects')
export class ProjectsController {
  // The KMS is called outside the transaction, so a slow KMS never holds a
  // database connection. It keeps no state, so a failed write leaves nothing
  // behind and the client can simply try again.
  @ApiOperation({ summary: 'Create a project with the caller as its admin' })
  @ApiCreatedResponse({ type: ProjectResponse })
  @ApiBadRequestResponse({ description: 'Validation failed' })
  @ApiForbiddenResponse({
    description: 'PLAN_LIMIT_REACHED: the free plan allows no more projects',
  })
  @ApiServiceUnavailableResponse({ description: 'The KMS is unavailable' })
  @ApiBadGatewayResponse({ description: 'The KMS call failed' })
  @RateLimit()
  @Post()
  async create(
    @CurrentUser() user: AuthUser,
    @Body() { name, description }: CreateProjectDto,
  ): Promise<ProjectResponse> {
    await assertProjectAllowed(user);
    const id = randomUUID();
    const wrapped = await kmsCall('createAndWrapNewProjectRootKey', {
      ProjectId: id,
    });
    assertSameId(id, wrapped.ProjectId);

    const project = await cipseqPrisma.$transaction(async (tx) => {
      await assertProjectAllowed(user, tx);
      const created = await tx.project.create({
        data: {
          id,
          name,
          description,
          adminUserId: user.id,
          keys: {
            create: {
              wrappedProjectRootKeyIv: wrapped.WrappedProjectRootKeyIV,
              wrappedProjectRootKey: wrapped.WrappedProjectRootKey,
              wrappedProjectRootKeyTag: wrapped.WrappedProjectRootKeyTag,
            },
          },
        },
        select: PROJECT_FIELDS,
      });
      await auditEvent(user.id, 'project.created', id, { name }, tx);
      return created;
    });
    return toProjectResponse(project, user.id);
  }

  // The passphrase goes to the KMS and is then dropped: it is never stored,
  // logged or written to the audit trail.
  @ApiOperation({ summary: "Initialise a project with the admin's passphrase" })
  @ApiOkResponse({ type: ProjectResponse })
  @ApiBadRequestResponse({ description: 'Validation failed' })
  @ApiForbiddenResponse({ description: 'Not the project admin' })
  @ApiNotFoundResponse({ description: 'No such project' })
  @ApiConflictResponse({ description: 'Already initialised' })
  @ApiServiceUnavailableResponse({ description: 'The KMS is unavailable' })
  @ApiBadGatewayResponse({ description: 'The KMS call failed' })
  @HttpCode(200)
  @RateLimit()
  @Post(':id/initialize')
  async initialize(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { passphrase }: InitializeProjectDto,
  ): Promise<ProjectResponse> {
    const project = await findProjectForAdmin(id, user.id);
    if (project.keys?.currentKeyVersion != null) {
      throw new ConflictException('The project is already initialised');
    }

    const rootKey = await cipseqPrisma.projectKeys.findUniqueOrThrow({
      where: { projectId: id },
      select: {
        wrappedProjectRootKeyIv: true,
        wrappedProjectRootKey: true,
        wrappedProjectRootKeyTag: true,
      },
    });
    const wrapped = await kmsCall('createAndWrapNewProjectEncryptionKey', {
      ProjectId: id,
      WrappedProjectRootKeyIV: rootKey.wrappedProjectRootKeyIv,
      WrappedProjectRootKey: rootKey.wrappedProjectRootKey,
      WrappedProjectRootKeyTag: rootKey.wrappedProjectRootKeyTag,
      UserPassphrase: passphrase,
    });
    assertSameId(id, wrapped.ProjectId);

    const encryptionKey = {
      wrappedProjectEncryptionKeyIv: wrapped.WrappedProjectEncryptionKeyIV,
      wrappedProjectEncryptionKey: wrapped.WrappedProjectEncryptionKey,
      wrappedProjectEncryptionKeyTag: wrapped.WrappedProjectEncryptionKeyTag,
      userPassphraseSalt: wrapped.UserPassphraseSalt,
    };

    try {
      await cipseqPrisma.$transaction([
        // The primary key rejects a second initialisation that got this far.
        cipseqPrisma.projectKeyVersion.create({
          data: { projectId: id, version: FIRST_KEY_VERSION },
        }),
        cipseqPrisma.projectKeys.update({
          where: { projectId: id },
          data: { ...encryptionKey, currentKeyVersion: FIRST_KEY_VERSION },
        }),
        auditEvent(user.id, 'project.initialized', id),
      ]);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('The project is already initialised');
      }
      throw error;
    }

    return toProjectResponse(
      { ...project, keys: { currentKeyVersion: FIRST_KEY_VERSION } },
      user.id,
    );
  }

  // Re-wraps the encryption key under a new passphrase and bumps the version. The
  // old wrapped key is overwritten, so the old passphrase stops working. Neither
  // passphrase is stored, logged or written to the audit trail.
  @ApiOperation({ summary: "Change a project's passphrase" })
  @ApiOkResponse({ type: ProjectResponse })
  @ApiBadRequestResponse({
    description: 'Validation failed, or the new passphrase is the current one',
  })
  @ApiForbiddenResponse({
    description: 'Not the project admin, or an incorrect passphrase',
  })
  @ApiNotFoundResponse({ description: 'No such project' })
  @ApiConflictResponse({
    description: 'Not initialised, or a concurrent rotation got there first',
  })
  @ApiTooManyRequestsResponse({ description: 'Too many incorrect passphrases' })
  @ApiServiceUnavailableResponse({ description: 'A dependency is unavailable' })
  @ApiBadGatewayResponse({ description: 'The KMS call failed' })
  @HttpCode(200)
  @RateLimit()
  @Post(':id/rotate')
  async rotate(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { currentPassphrase, newPassphrase }: RotateProjectDto,
  ): Promise<ProjectResponse> {
    const project = await findProjectForAdmin(id, user.id);
    if (project.keys?.currentKeyVersion == null) {
      throw new ConflictException('The project is not initialised');
    }
    if (currentPassphrase === newPassphrase) {
      throw new BadRequestException(
        'The new passphrase must be different from the current one',
      );
    }

    const toVersion = await withPassphraseAttempt(id, async () => {
      const keys = await cipseqPrisma.projectKeys.findUniqueOrThrow({
        where: { projectId: id },
      });
      if (
        keys.currentKeyVersion === null ||
        keys.userPassphraseSalt === null ||
        keys.wrappedProjectEncryptionKeyIv === null ||
        keys.wrappedProjectEncryptionKey === null ||
        keys.wrappedProjectEncryptionKeyTag === null
      ) {
        throw new Error(`Project ${id} has a key version but no wrapped key`);
      }

      const wrapped = await kmsCall(
        'rotateWrappingKeyforProjectEncryptionKey',
        {
          ProjectId: id,
          CurrentUserPassphrase: currentPassphrase,
          CurrentUserPassphraseSalt: keys.userPassphraseSalt,
          NewUserPassphrase: newPassphrase,
          CurrentWrappedProjectRootKeyIV: keys.wrappedProjectRootKeyIv,
          CurrentWrappedProjectRootKey: keys.wrappedProjectRootKey,
          CurrentWrappedProjectRootKeyTag: keys.wrappedProjectRootKeyTag,
          CurrentWrappedProjectEncryptionKeyIV:
            keys.wrappedProjectEncryptionKeyIv,
          CurrentWrappedProjectEncryptionKey: keys.wrappedProjectEncryptionKey,
          CurrentWrappedProjectEncryptionKeyTag:
            keys.wrappedProjectEncryptionKeyTag,
        },
      );
      assertSameId(id, wrapped.ProjectId);

      const fromVersion = keys.currentKeyVersion;
      const nextVersion = fromVersion + 1;
      try {
        await cipseqPrisma.$transaction([
          // The primary key rejects a second rotation from the same version.
          cipseqPrisma.projectKeyVersion.create({
            data: { projectId: id, version: nextVersion },
          }),
          cipseqPrisma.projectKeys.update({
            where: { projectId: id },
            data: {
              wrappedProjectEncryptionKeyIv:
                wrapped.NewWrappedProjectEncryptionKeyIV,
              wrappedProjectEncryptionKey:
                wrapped.NewWrappedProjectEncryptionKey,
              wrappedProjectEncryptionKeyTag:
                wrapped.NewWrappedProjectEncryptionKeyTag,
              userPassphraseSalt: wrapped.NewUserPassphraseSalt,
              currentKeyVersion: nextVersion,
            },
          }),
          auditEvent(user.id, 'project.key_rotated', id, {
            fromVersion,
            toVersion: nextVersion,
          }),
        ]);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ConflictException(
            'The project was rotated by another request',
          );
        }
        throw error;
      }
      return nextVersion;
    });

    return toProjectResponse(
      { ...project, keys: { currentKeyVersion: toVersion } },
      user.id,
    );
  }

  @ApiOperation({ summary: "List the signed-in user's projects, newest first" })
  @ApiOkResponse({ type: ProjectResponse, isArray: true })
  @Get()
  async list(@CurrentUser() user: AuthUser): Promise<ProjectResponse[]> {
    const projects = await cipseqPrisma.project.findMany({
      where: projectsOf(user.id),
      orderBy: { createdAt: 'desc' },
      select: PROJECT_FIELDS,
    });
    return projects.map((project) => toProjectResponse(project, user.id));
  }

  @ApiOperation({ summary: 'Get a project' })
  @ApiOkResponse({ type: ProjectResponse })
  @ApiBadRequestResponse({ description: 'Invalid project id' })
  @ApiNotFoundResponse({ description: 'No such project' })
  @Get(':id')
  async get(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ProjectResponse> {
    const project = await findProjectForMember(id, user.id);
    return toProjectResponse(project, user.id);
  }

  @ApiOperation({ summary: "Update a project's name or description" })
  @ApiOkResponse({ type: ProjectResponse })
  @ApiBadRequestResponse({ description: 'Validation failed' })
  @ApiForbiddenResponse({ description: 'Not the project admin' })
  @ApiNotFoundResponse({ description: 'No such project' })
  @RateLimit()
  @Patch(':id')
  async update(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { name, description }: UpdateProjectDto,
  ): Promise<ProjectResponse> {
    const project = await findProjectForAdmin(id, user.id);

    // Fields that weren't sent are undefined, which Prisma leaves unchanged.
    const changes = { name, description };
    const changed = Object.entries(changes)
      .filter(([, value]) => value !== undefined)
      .map(([field]) => field);
    if (changed.length === 0) {
      return toProjectResponse(project, user.id);
    }

    const [updated] = await cipseqPrisma.$transaction([
      cipseqPrisma.project.update({
        where: { id },
        data: changes,
        select: PROJECT_FIELDS,
      }),
      auditEvent(user.id, 'project.updated', id, {
        name: name ?? project.name,
        changed,
      }),
    ]);
    return toProjectResponse(updated, user.id);
  }

  // The keys, groups, members and devices all stay, so un-archiving brings the
  // project back as it was. Members lose access meanwhile, and engines can't
  // fetch its envelopes.
  @ApiOperation({ summary: 'Archive a project' })
  @ApiNoContentResponse({ description: 'Archived' })
  @ApiBadRequestResponse({ description: 'Invalid project id' })
  @ApiForbiddenResponse({ description: 'Not the project admin' })
  @ApiNotFoundResponse({ description: 'No such project' })
  @ApiConflictResponse({ description: 'Already archived' })
  @HttpCode(204)
  @RateLimit()
  @Post(':id/archive')
  async archive(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    const project = await findProjectForAdmin(id, user.id, {
      includeArchived: true,
    });
    if (project.archivedAt) {
      throw new ConflictException('The project is already archived');
    }

    await cipseqPrisma.$transaction([
      cipseqPrisma.project.update({
        where: { id },
        data: { archivedAt: new Date() },
      }),
      auditEvent(user.id, 'project.archived', id, { name: project.name }),
    ]);
  }

  // An archived project doesn't count towards the free plan, so un-archiving
  // checks it again, the same way creating one does.
  @ApiOperation({ summary: 'Un-archive a project' })
  @ApiNoContentResponse({ description: 'Un-archived' })
  @ApiBadRequestResponse({ description: 'Invalid project id' })
  @ApiForbiddenResponse({
    description:
      'Not the project admin, or `code: PLAN_LIMIT_REACHED`: the plan allows no more projects (`limit: projects`), or its people would need more seats than a company plan has (`limit: seats`)',
  })
  @ApiNotFoundResponse({ description: 'No such project' })
  @ApiConflictResponse({ description: 'Not archived' })
  @HttpCode(204)
  @RateLimit()
  @Post(':id/unarchive')
  async unarchive(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    const project = await findProjectForAdmin(id, user.id, {
      includeArchived: true,
    });
    if (!project.archivedAt) {
      throw new ConflictException('The project is not archived');
    }
    await assertProjectAllowed(user);

    await cipseqPrisma.$transaction(async (tx) => {
      await assertProjectAllowed(user, tx);
      const checkSeats = await seatCheckAround(user.id, tx);
      const { count } = await tx.project.updateMany({
        where: { id, archivedAt: { not: null }, deletedAt: null },
        data: { archivedAt: null },
      });
      // Un-archived or deleted by a concurrent request.
      if (count === 0) {
        throw new ConflictException('The project is not archived');
      }
      await checkSeats();
      await auditEvent(
        user.id,
        'project.unarchived',
        id,
        { name: project.name },
        tx,
      );
    });
  }

  // Permanent: the wrapped keys are destroyed, so nothing encrypted in this
  // project can ever be decrypted again. The row stays, with its name, for the
  // operation records and the audit trail (src/cipseq/deletions.ts).
  @ApiOperation({ summary: 'Permanently delete a project and all its groups' })
  @ApiNoContentResponse({ description: 'Deleted' })
  @ApiBadRequestResponse({
    description: 'Invalid project id, or confirmName is not the exact name',
  })
  @ApiForbiddenResponse({ description: 'Not the project admin' })
  @ApiNotFoundResponse({ description: 'No such project' })
  @ApiConflictResponse({
    description: 'An envelope job is running in one of its groups',
  })
  @HttpCode(204)
  @RateLimit()
  @Delete(':id')
  async delete(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { confirmName }: ConfirmNameDto,
  ): Promise<void> {
    const project = await findProjectForAdmin(id, user.id, {
      includeArchived: true,
    });
    if (!confirmsName(project.name, confirmName)) {
      throw new BadRequestException('confirmName must be the exact name');
    }
    const jobs = await cipseqPrisma.envelopeJob.findMany({
      where: { group: { projectId: id }, status: 'RUNNING' },
      select: { status: true, lastActiveAt: true },
    });
    if (jobs.some(isEnvelopeJobRunning)) {
      throw new ConflictException(
        'An envelope job is running in this project. Try again when it finishes',
      );
    }

    await cipseqPrisma.$transaction([
      ...projectDeletionWrites(project),
      auditEvent(user.id, 'project.deleted', id, {
        name: project.name,
        permanent: true,
      }),
    ]);
  }

  @ApiOperation({
    summary: 'Remove someone from every group in the project',
  })
  @ApiNoContentResponse({ description: 'Removed' })
  @ApiBadRequestResponse({ description: 'The target is the project admin' })
  @ApiForbiddenResponse({ description: 'Not the project admin' })
  @ApiNotFoundResponse({ description: 'No such project or member' })
  @HttpCode(204)
  @RateLimit()
  @Post(':id/members/:userId/revoke')
  async revokeMember(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('userId') userId: string,
  ): Promise<void> {
    await findProjectForAdmin(id, user.id);
    assertMayRevokeMember({
      actorUserId: user.id,
      adminUserId: user.id,
      targetUserId: userId,
    });
    const member = await cipseqPrisma.groupMember.findFirst({
      where: { userId, group: { projectId: id, archivedAt: null } },
      select: { userId: true },
    });
    if (!member) {
      throw new NotFoundException();
    }

    await cipseqPrisma.$transaction([
      ...memberFromProjectWrites(user.id, id, userId),
      auditEvent(user.id, 'project.member_revoked', id, {
        targetUserId: userId,
      }),
    ]);
  }
}
