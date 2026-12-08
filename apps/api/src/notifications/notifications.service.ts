import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import {
  createAuthorizedProjectScope,
  createRepositories,
  type NewNotification,
  type ProjectScope,
  type Repositories,
} from '@envvault/database';
import {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_CATEGORY_OF,
  type Notification,
  type NotificationList,
  type NotificationPreferenceList,
  type NotificationType,
  type notificationQuerySchema,
  type updateNotificationPreferencesInputSchema,
} from '@envvault/shared';
import type { z } from 'zod';
import { ApiException } from '../common/api-exception.js';
import { DatabaseService } from '../database/database.service.js';
import { backgroundCaller, backgroundEnvironment } from '../integrations/actor-access.js';

const MAX_CANDIDATES = 100;

export interface IntegrationEvent {
  scope: { workspaceId: string; projectId: string };
  type: NotificationType;
  title: string;
  body: string;
  /** Where the notification opens, inside the project. */
  path: string;
  /** Identifies the repeat: the same key reaches a person at most once. */
  dedupe: string;
  /** Named people, plus holders of a permission on the project or an environment. */
  users?: readonly (string | null | undefined)[];
  audience?: { permission: string; environmentId?: string };
  /** People left out even when the audience includes them (whoever caused the event). */
  exclude?: readonly (string | null | undefined)[];
}

/** An event for named people that opens anywhere in the app, not only inside a project. */
export interface DirectEvent {
  workspaceId: string | null;
  type: NotificationType;
  title: string;
  body: string;
  /** App path starting with a slash. Built by the caller from ids only. */
  link: string;
  dedupe: string;
  users: readonly (string | null | undefined)[];
}

/** Hours since the epoch, for keys that should allow one reminder per hour. */
export function hourBucket(now: Date): number {
  return Math.floor(now.getTime() / 3_600_000);
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(private readonly database: DatabaseService) {}

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  private present(row: {
    id: string;
    type: string;
    title: string;
    body: string | null;
    workspaceId: string | null;
    data: unknown;
    readAt: Date | null;
    createdAt: Date;
  }): Notification {
    const link = (row.data as { link?: unknown } | null)?.link;
    return {
      id: row.id,
      type: row.type,
      title: row.title,
      body: row.body,
      workspaceId: row.workspaceId,
      link: typeof link === 'string' ? link : null,
      readAt: row.readAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }

  async list(
    userId: string,
    query: z.output<typeof notificationQuerySchema>,
  ): Promise<NotificationList> {
    const { items, total, unread } = await this.repos.notifications.list(userId, {
      unreadOnly: query.unreadOnly,
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    });
    return {
      items: items.map((row) => this.present(row)),
      page: query.page,
      pageSize: query.pageSize,
      total,
      unread,
    };
  }

  async markRead(userId: string, id: string): Promise<void> {
    if (!(await this.repos.notifications.markRead(userId, id, new Date()))) {
      throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Not found');
    }
  }

  async markAllRead(userId: string): Promise<void> {
    await this.repos.notifications.markAllRead(userId, new Date());
  }

  async preferences(userId: string): Promise<NotificationPreferenceList> {
    const stored = new Map(
      (await this.repos.notifications.preferences(userId)).map((p) => [p.category, p.inApp]),
    );
    return {
      items: NOTIFICATION_CATEGORIES.map((category) => ({
        category,
        inApp: stored.get(category) ?? true,
      })),
    };
  }

  async updatePreferences(
    userId: string,
    input: z.output<typeof updateNotificationPreferencesInputSchema>,
  ): Promise<NotificationPreferenceList> {
    for (const item of input.items) {
      await this.repos.notifications.setPreference(userId, item.category, item.inApp);
    }
    return this.preferences(userId);
  }

  private async holders(
    scope: ProjectScope,
    permission: string,
    environmentId: string | undefined,
  ): Promise<string[]> {
    const repos = this.repos;
    const [members, inherited] = await Promise.all([
      repos.projectMembers.list(scope),
      repos.projectMembers.listInherited(scope),
    ]);
    const candidates = [...new Set([...members, ...inherited].map((m) => m.user.id))].slice(
      0,
      MAX_CANDIDATES,
    );
    const holders: string[] = [];
    for (const userId of candidates) {
      const caller = await backgroundCaller(
        repos,
        scope.workspaceId,
        scope.projectId,
        userId,
        null,
      );
      if (!caller) continue;
      if (environmentId) {
        const environment = await backgroundEnvironment(repos, caller, environmentId);
        if (environment?.permissions.has(permission)) holders.push(userId);
      } else if (caller.project.permissions.has(permission)) {
        holders.push(userId);
      }
    }
    return holders;
  }

  /**
   * Best effort: a notification that cannot be written is logged and dropped,
   * so it can never fail the job or decision it reports. Text is built by
   * callers from names and codes only, never values or provider messages.
   */
  async notify(event: IntegrationEvent): Promise<void> {
    try {
      const scope = createAuthorizedProjectScope(event.scope.workspaceId, event.scope.projectId);
      const audience = event.audience
        ? await this.holders(scope, event.audience.permission, event.audience.environmentId)
        : [];
      const named = (event.users ?? []).filter((u): u is string => Boolean(u));
      const excluded = new Set(event.exclude ?? []);
      const recipients = [...new Set([...named, ...audience])].filter((id) => !excluded.has(id));
      const muted = await this.repos.notifications.mutedAmong(
        recipients,
        NOTIFICATION_CATEGORY_OF[event.type],
      );
      const link = `/workspaces/${event.scope.workspaceId}/projects/${event.scope.projectId}/${event.path}`;
      const rows: NewNotification[] = recipients
        .filter((id) => !muted.has(id))
        .map((recipientId) => ({
          recipientId,
          workspaceId: event.scope.workspaceId,
          type: event.type,
          title: event.title,
          body: event.body,
          data: { link },
          dedupeKey: event.dedupe.slice(0, 200),
        }));
      await this.repos.notifications.createMany(rows);
    } catch (error) {
      this.logger.warn(
        `Notification not written (${error instanceof Error ? error.name : 'unknown'})`,
      );
    }
  }

  /** Like {@link notify}, for named people and a link outside a project. Best effort. */
  async notifyUsers(event: DirectEvent): Promise<void> {
    try {
      if (!event.link.startsWith('/') || event.link.startsWith('//')) return;
      const recipients = [...new Set(event.users.filter((u): u is string => Boolean(u)))];
      if (recipients.length === 0) return;
      const muted = await this.repos.notifications.mutedAmong(
        recipients,
        NOTIFICATION_CATEGORY_OF[event.type],
      );
      await this.repos.notifications.createMany(
        recipients
          .filter((id) => !muted.has(id))
          .map((recipientId) => ({
            recipientId,
            workspaceId: event.workspaceId,
            type: event.type,
            title: event.title,
            body: event.body,
            data: { link: event.link },
            dedupeKey: event.dedupe.slice(0, 200),
          })),
      );
    } catch (error) {
      this.logger.warn(
        `Notification not written (${error instanceof Error ? error.name : 'unknown'})`,
      );
    }
  }
}
