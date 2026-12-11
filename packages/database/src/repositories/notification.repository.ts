import type { DbClient } from '../client.js';

export interface NewNotification {
  recipientId: string;
  workspaceId: string | null;
  type: string;
  title: string;
  body: string | null;
  data: Record<string, string | number | boolean | null>;
  dedupeKey: string | null;
}

/** A person's own notifications; every read and write names the recipient. */
export class NotificationRepository {
  constructor(private readonly db: DbClient) {}

  /** A duplicate key is skipped silently: that is how a repeated event is absorbed. */
  async createMany(rows: NewNotification[]): Promise<number> {
    if (rows.length === 0) return 0;
    const result = await this.db.notification.createMany({
      data: rows,
      skipDuplicates: true,
    });
    return result.count;
  }

  async list(recipientId: string, input: { unreadOnly: boolean; skip: number; take: number }) {
    const where = { recipientId, ...(input.unreadOnly ? { readAt: null } : {}) };
    const [items, total, unread] = await Promise.all([
      this.db.notification.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: input.skip,
        take: input.take,
      }),
      this.db.notification.count({ where }),
      this.db.notification.count({ where: { recipientId, readAt: null } }),
    ]);
    return { items, total, unread };
  }

  async markRead(recipientId: string, id: string, now: Date): Promise<boolean> {
    const result = await this.db.notification.updateMany({
      where: { id, recipientId },
      data: { readAt: now },
    });
    return result.count === 1;
  }

  async markAllRead(recipientId: string, now: Date): Promise<number> {
    const result = await this.db.notification.updateMany({
      where: { recipientId, readAt: null },
      data: { readAt: now },
    });
    return result.count;
  }

  async preferences(userId: string): Promise<{ category: string; inApp: boolean }[]> {
    return this.db.notificationPreference.findMany({
      where: { userId },
      select: { category: true, inApp: true },
    });
  }

  async setPreference(userId: string, category: string, inApp: boolean): Promise<void> {
    await this.db.notificationPreference.upsert({
      where: { userId_category: { userId, category } },
      create: { userId, category, inApp },
      update: { inApp },
    });
  }

  /** People who turned a category off, out of a candidate list. */
  async mutedAmong(userIds: string[], category: string): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const rows = await this.db.notificationPreference.findMany({
      where: { userId: { in: userIds }, category, inApp: false },
      select: { userId: true },
    });
    return new Set(rows.map((r) => r.userId));
  }

  async purgeOlderThan(before: Date, limit: number): Promise<number> {
    const rows = await this.db.notification.findMany({
      where: { createdAt: { lt: before } },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
    if (rows.length === 0) return 0;
    const result = await this.db.notification.deleteMany({
      where: { id: { in: rows.map((r) => r.id) } },
    });
    return result.count;
  }
}
