import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { createRepositories, summarizeDatabaseError, withTransaction } from '@envvault/database';
import { COLLABORATION_LIMITS, NOTIFICATION_TYPES } from '@envvault/shared';
import { APP_ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import { DatabaseService } from '../database/database.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { ChangeRequestsService } from './change-requests.service.js';
import { SecretSharesService } from './secret-shares.service.js';
import { TemporaryAccessService } from './temporary-access.service.js';

const BATCH = 100;

/**
 * Periodic housekeeping for collaboration records. Nothing here enforces
 * anything: an expired request, grant or share is already refused by the
 * request that meets it. The sweep closes the records, removes what stopped
 * counting and tells the people concerned. Every step is a conditional
 * update, so any number of instances can run it.
 */
@Injectable()
export class CollaborationWorkerService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('CollaborationWorker');
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    @Inject(APP_ENV) private readonly env: Env,
    private readonly database: DatabaseService,
    private readonly temporaryAccess: TemporaryAccessService,
    private readonly shares: SecretSharesService,
    private readonly notifications: NotificationsService,
    private readonly requests: ChangeRequestsService,
  ) {}

  onApplicationBootstrap(): void {
    const seconds = this.env.COLLABORATION_SWEEP_SECONDS;
    if (seconds === 0) return;
    this.timer = setInterval(() => void this.tick(), seconds * 1000);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.sweep(new Date());
    } catch (error) {
      const code =
        summarizeDatabaseError(error)?.code ?? (error instanceof Error ? error.name : 'unknown');
      this.logger.warn(`Sweep failed (${code})`);
    } finally {
      this.running = false;
    }
  }

  /** One pass. Tests call it directly with the time they want it to be. */
  async sweep(now: Date): Promise<void> {
    await this.closeRequests(now);
    await this.requests.workspaceRequests.remindDelayed(now, BATCH);
    await this.requests.workspaceRequests.releaseDelayed(now, BATCH);
    await this.requests.workspaceRequests.executeApproved(now, BATCH);
    await this.requests.workspaceRequests.maintain(now);
    await this.temporaryAccess.sweep(now);
    await this.shares.sweep(now);
  }

  private async closeRequests(now: Date): Promise<void> {
    const repos = createRepositories(this.database.client);
    const close = async (
      row: {
        id: string;
        workspaceId: string;
        // Both null for a request about the workspace itself.
        projectId: string | null;
        environmentId: string | null;
        requestedById: string;
        title: string;
      },
      from: ('DRAFT' | 'PENDING_REVIEW' | 'APPROVED' | 'CONFLICTED' | 'EXECUTING')[],
      to: 'EXPIRED' | 'FAILED',
    ) => {
      const moved = await withTransaction(this.database.client, async (tx) => {
        const inTx = createRepositories(tx);
        // A request someone is applying right now is theirs to close; waiting
        // on its lock would stall every sweep behind one slow restore.
        if (!(await inTx.changeRequests.tryLock(row.id))) return false;
        const done = await inTx.changeRequests.transition(row.id, from, to, {
          now,
          ...(to === 'FAILED'
            ? {
                outcome: {
                  code: 'EXECUTION_TIMEOUT',
                  message:
                    'Applying this request did not finish. Check the environment history before trying again with a new request.',
                  applied: 0,
                  conflicts: [],
                },
              }
            : {}),
        });
        if (!done) return false;
        await inTx.audit.appendSystem({
          workspaceId: row.workspaceId,
          projectId: row.projectId,
          environmentId: row.environmentId,
          action: to === 'EXPIRED' ? 'change_request.expired' : 'change_request.failed',
          outcome: to === 'EXPIRED' ? 'SUCCESS' : 'FAILURE',
          resourceType: 'change_request',
          resourceId: row.id,
          metadata: to === 'FAILED' ? { errorCode: 'EXECUTION_TIMEOUT' } : {},
        });
        return true;
      });
      if (!moved) return;
      const type =
        to === 'EXPIRED' ? NOTIFICATION_TYPES.changeExpired : NOTIFICATION_TYPES.changeFailed;
      const title =
        to === 'EXPIRED'
          ? 'Your change request expired'
          : 'Your change request could not be applied';
      const { projectId } = row;
      if (projectId === null) {
        await this.requests.workspaceRequests.closed(row, type, title);
        return;
      }
      await this.notifications.notify({
        scope: { workspaceId: row.workspaceId, projectId },
        type,
        title,
        body: row.title,
        path: `change-requests/${row.id}`,
        dedupe: `cr:${row.id}:${type}`,
        users: [row.requestedById],
      });
    };
    for (const row of await repos.changeRequests.expired(now, BATCH)) {
      await close(row, ['DRAFT', 'PENDING_REVIEW', 'APPROVED', 'CONFLICTED'], 'EXPIRED');
    }
    const stale = new Date(now.getTime() - COLLABORATION_LIMITS.executingTimeoutMinutes * 60_000);
    for (const row of await repos.changeRequests.staleExecuting(stale, BATCH)) {
      await close(row, ['EXECUTING'], 'FAILED');
    }
  }
}
