import { HttpStatus, Injectable } from '@nestjs/common';
import {
  type ChangeRequestCommentRecord,
  type ChangeRequestRecord,
  createRepositories,
  type Repositories,
  withTransaction,
} from '@envvault/database';
import {
  type ChangeRequestComment,
  type ChangeRequestCommentList,
  COLLABORATION_ERROR_CODES,
  COLLABORATION_LIMITS,
  type createCommentInputSchema,
  NOTIFICATION_TYPES,
} from '@envvault/shared';
import type { z } from 'zod';
import { currentEnvironmentPermissions } from '../auth/current-access.js';
import type { AuthorizedEnvironment } from '../auth/principal.js';
import { uuidV7 } from '../common/uuid-v7.js';
import { DatabaseService } from '../database/database.service.js';
import type { ProjectCaller } from '../intelligence/environment-access.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { notFound } from '../secrets/secret-vault.service.js';
import { canReviewKind } from './access.js';
import { ChangeRequestsService, fail, forbidden, scopeOf } from './change-requests.service.js';

type CreateInput = z.output<typeof createCommentInputSchema>;
interface UserRef {
  id: string;
  email: string;
  displayName: string | null;
}

/**
 * The discussion on a change request. Whoever can see the request can read
 * and write here; nobody else can, and a mention never widens that: only
 * people who can already see the environment can be mentioned. Bodies are
 * stored and returned as plain text and are never interpreted as markup.
 * Edits and deletions are audited without the text.
 */
@Injectable()
export class CommentsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly requests: ChangeRequestsService,
    private readonly notifications: NotificationsService,
  ) {}

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  private canModerate(record: ChangeRequestRecord, environment: AuthorizedEnvironment): boolean {
    return canReviewKind(record.kind, environment);
  }

  private present(
    comment: ChangeRequestCommentRecord,
    people: Map<string, UserRef>,
    caller: ProjectCaller,
    record: ChangeRequestRecord,
    environment: AuthorizedEnvironment,
  ): ChangeRequestComment {
    const live = comment.deletedAt === null;
    const own = comment.authorId === caller.principal.userId;
    const moderator = this.canModerate(record, environment);
    return {
      id: comment.id,
      parentId: comment.parentId,
      author: comment.author,
      body: comment.body,
      mentions: comment.mentions.flatMap((id) => people.get(id) ?? []),
      resolvedAt: comment.resolvedAt?.toISOString() ?? null,
      resolvedBy: comment.resolvedBy,
      editedAt: comment.editedAt?.toISOString() ?? null,
      deletedAt: comment.deletedAt?.toISOString() ?? null,
      createdAt: comment.createdAt.toISOString(),
      viewer: {
        canEdit: live && own,
        canDelete: live && (own || moderator),
        canResolve:
          live &&
          comment.parentId === null &&
          (own || moderator || record.requestedById === caller.principal.userId),
      },
    };
  }

  private async mentionable(caller: ProjectCaller): Promise<Map<string, UserRef>> {
    const repos = this.repos;
    const [members, inherited] = await Promise.all([
      repos.projectMembers.list(caller.project.scope),
      repos.projectMembers.listInherited(caller.project.scope),
    ]);
    return new Map([...members, ...inherited].map((m) => [m.user.id, m.user]));
  }

  async list(caller: ProjectCaller, requestId: string): Promise<ChangeRequestCommentList> {
    const { record, environment } = await this.requests.load(caller, requestId);
    const repos = this.repos;
    const [comments, mentionable] = await Promise.all([
      repos.changeRequestComments.list(record.id, COLLABORATION_LIMITS.maxCommentsPerRequest),
      this.mentionable(caller),
    ]);
    const mentioned = [...new Set(comments.flatMap((c) => c.mentions))];
    const people = new Map(mentionable);
    const missing = mentioned.filter((id) => !people.has(id));
    for (const user of await repos.changeRequestComments.users(missing)) people.set(user.id, user);
    return {
      items: comments.map((c) => this.present(c, people, caller, record, environment)),
      mentionable: [...mentionable.values()].filter((u) => u.id !== caller.principal.userId),
    };
  }

  private async one(
    caller: ProjectCaller,
    record: ChangeRequestRecord,
    environment: AuthorizedEnvironment,
    commentId: string,
  ): Promise<ChangeRequestComment> {
    const repos = this.repos;
    const comment = await repos.changeRequestComments.get(record.id, commentId);
    if (!comment) throw notFound();
    const people = new Map(
      (await repos.changeRequestComments.users(comment.mentions)).map((u) => [u.id, u]),
    );
    return this.present(comment, people, caller, record, environment);
  }

  private async audit(
    repos: Repositories,
    caller: ProjectCaller,
    record: ChangeRequestRecord,
    action: string,
    commentId: string,
    extra: Record<string, string | number | boolean> = {},
  ): Promise<void> {
    await this.requests.audit(repos, caller, record, action, { commentId, ...extra });
  }

  async create(
    caller: ProjectCaller,
    requestId: string,
    input: CreateInput,
  ): Promise<ChangeRequestComment> {
    const { record, environment } = await this.requests.load(caller, requestId);
    const repos = this.repos;
    const userId = caller.principal.userId;
    let parentAuthor: string | null = null;
    if (input.parentId) {
      const parent = await repos.changeRequestComments.get(record.id, input.parentId);
      if (!parent || parent.deletedAt) throw notFound();
      if (parent.parentId !== null) {
        throw fail(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'VALIDATION_FAILED',
          'Reply to the first comment of the thread.',
        );
      }
      parentAuthor = parent.authorId;
    }
    const mentions = input.mentions.filter((id) => id !== userId);
    for (const mentioned of mentions) {
      // The same check as a request would get: no access, no mention, no notification.
      const permissions = await currentEnvironmentPermissions(repos, mentioned, scopeOf(record));
      if (!permissions.has('environment:read')) {
        throw fail(
          HttpStatus.UNPROCESSABLE_ENTITY,
          COLLABORATION_ERROR_CODES.MENTION_NOT_ALLOWED,
          'Only people who can see this environment can be mentioned.',
        );
      }
    }
    const id = uuidV7();
    await withTransaction(this.database.client, async (tx) => {
      const inTx = createRepositories(tx);
      await inTx.changeRequests.lock(record.id);
      if (
        (await inTx.changeRequestComments.count(record.id)) >=
        COLLABORATION_LIMITS.maxCommentsPerRequest
      ) {
        throw fail(
          HttpStatus.CONFLICT,
          COLLABORATION_ERROR_CODES.COMMENT_LIMIT_REACHED,
          'This request has reached its comment limit.',
        );
      }
      await inTx.changeRequestComments.create({
        id,
        workspaceId: record.workspaceId,
        changeRequestId: record.id,
        parentId: input.parentId ?? null,
        authorId: userId,
        body: input.body,
        mentions,
      });
      await this.audit(inTx, caller, record, 'change_request.commented', id, {
        reply: Boolean(input.parentId),
        mentions: mentions.length,
      });
    });
    const event = {
      scope: record,
      body: record.title,
      path: `change-requests/${record.id}`,
    };
    await this.notifications.notify({
      ...event,
      type: NOTIFICATION_TYPES.changeMentioned,
      title: 'You were mentioned on a change request',
      dedupe: `cr:${record.id}:mention:${id}`,
      users: mentions,
    });
    await this.notifications.notify({
      ...event,
      type: NOTIFICATION_TYPES.changeCommented,
      title: 'New comment on a change request',
      dedupe: `cr:${record.id}:comment:${id}`,
      users: [record.requestedById, parentAuthor],
      exclude: [userId, ...mentions],
    });
    return this.one(caller, record, environment, id);
  }

  private async editable(caller: ProjectCaller, requestId: string, commentId: string) {
    const loaded = await this.requests.load(caller, requestId);
    const comment = await this.repos.changeRequestComments.get(loaded.record.id, commentId);
    if (!comment) throw notFound();
    if (comment.deletedAt) {
      throw fail(
        HttpStatus.CONFLICT,
        COLLABORATION_ERROR_CODES.COMMENT_NOT_EDITABLE,
        'This comment was deleted.',
      );
    }
    return { ...loaded, comment };
  }

  async edit(
    caller: ProjectCaller,
    requestId: string,
    commentId: string,
    body: string,
  ): Promise<ChangeRequestComment> {
    const { record, environment, comment } = await this.editable(caller, requestId, commentId);
    if (comment.authorId !== caller.principal.userId) {
      throw forbidden('Only the author can edit a comment.');
    }
    await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      await repos.changeRequestComments.edit(commentId, body, new Date());
      await this.audit(repos, caller, record, 'change_request.comment_edited', commentId);
    });
    return this.one(caller, record, environment, commentId);
  }

  async remove(caller: ProjectCaller, requestId: string, commentId: string): Promise<void> {
    const { record, environment, comment } = await this.editable(caller, requestId, commentId);
    const own = comment.authorId === caller.principal.userId;
    if (!own && !this.canModerate(record, environment)) throw forbidden();
    await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      await repos.changeRequestComments.remove(commentId, caller.principal.userId, new Date());
      await this.audit(repos, caller, record, 'change_request.comment_deleted', commentId, {
        byAuthor: own,
      });
    });
  }

  async setResolved(
    caller: ProjectCaller,
    requestId: string,
    commentId: string,
    resolved: boolean,
  ): Promise<ChangeRequestComment> {
    const { record, environment, comment } = await this.editable(caller, requestId, commentId);
    const userId = caller.principal.userId;
    if (comment.parentId !== null) {
      throw fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'VALIDATION_FAILED',
        'Resolve the first comment of the thread.',
      );
    }
    if (
      comment.authorId !== userId &&
      record.requestedById !== userId &&
      !this.canModerate(record, environment)
    ) {
      throw forbidden();
    }
    await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      await repos.changeRequestComments.setResolved(
        commentId,
        resolved ? { userId, now: new Date() } : null,
      );
      await this.audit(
        repos,
        caller,
        record,
        resolved ? 'change_request.comment_resolved' : 'change_request.comment_reopened',
        commentId,
      );
    });
    return this.one(caller, record, environment, commentId);
  }
}
