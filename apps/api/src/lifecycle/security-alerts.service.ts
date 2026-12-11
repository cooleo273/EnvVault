import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import {
  createAuthorizedWorkspaceScope,
  createRepositories,
  type Repositories,
  type SecurityAlertRecord,
} from '@envvault/database';
import {
  type AlertKind,
  type AlertSeverity,
  type AlertType,
  DETECTION_RULES,
  ENCRYPTION_ALERT_PERMISSION,
  type DetectionRule,
  type DetectionRuleList,
  LIFECYCLE_ERROR_CODES,
  NOTIFICATION_TYPES,
  type SecurityAlert,
  type SecurityAlertList,
  type securityAlertQuerySchema,
  type SecuritySummary,
  type updateDetectionRuleInputSchema,
  type updateSecurityAlertInputSchema,
} from '@envvault/shared';
import type { z } from 'zod';
import type { AuthorizedWorkspace, Principal } from '../auth/principal.js';
import { uuidV7 } from '../common/uuid-v7.js';
import { DatabaseService } from '../database/database.service.js';
import { loadVisibleEnvironments } from '../collaboration/access.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { alertLink, fail, forbidden, notFound, presentAlert } from './present.js';

const DAY_MS = 86_400_000;

export interface AlertInput {
  workspaceId: string;
  type: AlertType;
  kind: AlertKind;
  severity: AlertSeverity;
  title: string;
  /** Counts, key names and codes. Callers never put a value, a token or free text here. */
  detail: {
    count?: number;
    threshold?: number;
    windowMinutes?: number;
    secretKey?: string;
    errorCode?: string | null;
    daysLeft?: number;
    serviceIdentityId?: string | null;
  };
  dedupeKey: string;
  projectId?: string | null;
  environmentId?: string | null;
  secretId?: string | null;
  rotationId?: string | null;
  subjectUserId?: string | null;
  /** People told besides the alert managers: an owner, a requester. */
  notify?: readonly (string | null | undefined)[];
  /** A repeat of a fact counts as another occurrence; a repeat of a count does not. */
  countRepeat?: boolean;
  now?: Date;
}

/**
 * Security alerts: one row per thing worth a person's attention, raised by
 * the rotation engine, the expiry scheduler and the detection rules. Raising
 * is idempotent per dedupe key, so a loop or a retry cannot flood anyone.
 */
@Injectable()
export class SecurityAlertsService {
  private readonly logger = new Logger(SecurityAlertsService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly notifications: NotificationsService,
  ) {}

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  /**
   * Best effort, like notifications: an alert that cannot be written is
   * logged and dropped so it never fails the work it reports on.
   */
  async raise(input: AlertInput): Promise<string | null> {
    try {
      const repos = this.repos;
      const now = input.now ?? new Date();
      // Drops fields the caller left out.
      const detail = JSON.parse(JSON.stringify(input.detail)) as Record<
        string,
        string | number | null
      >;
      const { id, created } = await repos.securityAlerts.raise(
        {
          id: uuidV7(),
          workspaceId: input.workspaceId,
          type: input.type,
          kind: input.kind,
          severity: input.severity,
          title: input.title.slice(0, 200),
          detail,
          dedupeKey: input.dedupeKey.slice(0, 200),
          projectId: input.projectId ?? null,
          environmentId: input.environmentId ?? null,
          secretId: input.secretId ?? null,
          rotationId: input.rotationId ?? null,
          subjectUserId: input.subjectUserId ?? null,
          now,
        },
        input.countRepeat ?? false,
      );
      if (!created || input.severity === 'INFO') return id;
      // Alerts about the workspace key go to the people who can change it.
      const managers = await repos.securityAlerts.holdersOf(
        input.workspaceId,
        input.type.startsWith('encryption.')
          ? ENCRYPTION_ALERT_PERMISSION
          : 'security_alert:manage',
      );
      const record = await repos.securityAlerts.get(
        createAuthorizedWorkspaceScope(input.workspaceId),
        id,
      );
      if (!record) return id;
      await this.notifications.notifyUsers({
        workspaceId: input.workspaceId,
        type: NOTIFICATION_TYPES.securityAlert,
        title: input.title.slice(0, 200),
        body: this.body(input),
        link: alertLink(record),
        dedupe: `alert:${id}`,
        // The person an alert is about is not told through it.
        users: [...managers, ...(input.notify ?? [])].filter((u) => u !== input.subjectUserId),
      });
      return id;
    } catch (error) {
      this.logger.warn(`Alert not written (${error instanceof Error ? error.name : 'unknown'})`);
      return null;
    }
  }

  private body(input: AlertInput): string {
    const { detail } = input;
    if (detail.count !== undefined && detail.windowMinutes !== undefined) {
      return `${String(detail.count)} events in ${String(detail.windowMinutes)} minutes. This is a signal to look at, not proof of misuse.`;
    }
    if (input.type === 'encryption.provider_unavailable') {
      return 'Values in this workspace cannot be read or stored until the key provider answers again. Nothing was read from another key.';
    }
    if (input.type === 'encryption.key_change_pending') {
      return 'Nobody else can decide this change, so it waits 24 hours and then runs. Cancel it if it is not expected.';
    }
    if (input.type === 'encryption.key_access_denied') {
      return 'The key provider refused access to this workspace key. Values stay unreadable until access is restored.';
    }
    if (detail.secretKey && detail.daysLeft !== undefined) {
      return `${detail.secretKey}: ${String(detail.daysLeft)} days left.`;
    }
    if (detail.secretKey) {
      return detail.errorCode ? `${detail.secretKey} (${detail.errorCode})` : detail.secretKey;
    }
    return 'Open the alert for details.';
  }

  private canManage(workspace: AuthorizedWorkspace): boolean {
    return workspace.membership.permissions.includes('security_alert:manage');
  }

  async list(
    workspace: AuthorizedWorkspace,
    principal: Principal,
    query: z.output<typeof securityAlertQuerySchema>,
  ): Promise<SecurityAlertList> {
    const { items, total } = await this.repos.securityAlerts.list(
      workspace.scope,
      {
        status: query.status,
        severity: query.severity,
        kind: query.kind,
        type: query.type,
        projectId: query.projectId,
        environmentId: query.environmentId,
        assigneeId: query.assignedToMe ? principal.userId : undefined,
      },
      { skip: (query.page - 1) * query.pageSize, take: query.pageSize },
    );
    const manage = this.canManage(workspace);
    return {
      items: items.map((item) => presentAlert(item, manage)),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  private async load(workspace: AuthorizedWorkspace, id: string): Promise<SecurityAlertRecord> {
    const record = await this.repos.securityAlerts.get(workspace.scope, id);
    if (!record) throw notFound();
    return record;
  }

  async get(workspace: AuthorizedWorkspace, id: string): Promise<SecurityAlert> {
    return presentAlert(await this.load(workspace, id), this.canManage(workspace));
  }

  async update(
    workspace: AuthorizedWorkspace,
    principal: Principal,
    id: string,
    input: z.output<typeof updateSecurityAlertInputSchema>,
    requestId: string | null,
  ): Promise<SecurityAlert> {
    if (!this.canManage(workspace)) throw forbidden();
    const record = await this.load(workspace, id);
    const repos = this.repos;
    const now = new Date();
    const resolved = () =>
      fail(
        HttpStatus.CONFLICT,
        LIFECYCLE_ERROR_CODES.ALERT_ALREADY_RESOLVED,
        'This alert is already resolved.',
      );
    if (record.status === 'RESOLVED') throw resolved();
    const changes: Record<string, string | null> = {};
    if (input.assigneeMembershipId !== undefined) {
      const assignee =
        input.assigneeMembershipId === null
          ? null
          : await repos.securityAlerts.memberUser(
              workspace.scope.workspaceId,
              input.assigneeMembershipId,
            );
      if (input.assigneeMembershipId !== null && !assignee) {
        throw fail(
          HttpStatus.UNPROCESSABLE_ENTITY,
          LIFECYCLE_ERROR_CODES.ALERT_ASSIGNEE_INVALID,
          'Choose an active member of this workspace.',
        );
      }
      if (!(await repos.securityAlerts.assign(workspace.scope, id, assignee))) throw resolved();
      changes.assignee = assignee;
      if (assignee && assignee !== principal.userId) {
        await this.notifications.notifyUsers({
          workspaceId: workspace.scope.workspaceId,
          type: NOTIFICATION_TYPES.securityAlertAssigned,
          title: 'A security alert was assigned to you',
          body: record.title,
          link: alertLink(record),
          dedupe: `alert:${id}:assigned:${assignee}`,
          users: [assignee],
        });
      }
    }
    if (input.status === 'ACKNOWLEDGED' && record.status === 'OPEN') {
      await repos.securityAlerts.acknowledge(workspace.scope, id, principal.userId, now);
      changes.status = 'ACKNOWLEDGED';
    }
    if (input.status === 'RESOLVED') {
      if (!(await repos.securityAlerts.resolve(workspace.scope, id, principal.userId, now))) {
        throw resolved();
      }
      changes.status = 'RESOLVED';
    }
    await repos.audit.append({
      workspaceId: workspace.scope.workspaceId,
      projectId: record.projectId,
      environmentId: record.environmentId,
      actorUserId: principal.userId,
      action: 'security_alert.updated',
      outcome: 'SUCCESS',
      resourceType: 'security_alert',
      resourceId: id,
      requestId,
      metadata: { type: record.type, ...changes },
    });
    return this.get(workspace, id);
  }

  async rules(workspace: AuthorizedWorkspace): Promise<DetectionRuleList> {
    const custom = new Map(
      (await this.repos.securityAlerts.rules(workspace.scope.workspaceId)).map((r) => [r.key, r]),
    );
    const items: DetectionRule[] = DETECTION_RULES.map((rule) => {
      const own = custom.get(rule.key);
      return {
        key: rule.key,
        title: rule.title,
        description: rule.description,
        enabled: own?.enabled ?? true,
        threshold: own?.threshold ?? rule.threshold,
        windowMinutes: own?.windowMinutes ?? rule.windowMinutes,
        severity: own?.severity ?? rule.severity,
        customized: own !== undefined,
      };
    });
    return { items };
  }

  async updateRule(
    workspace: AuthorizedWorkspace,
    principal: Principal,
    key: string,
    input: z.output<typeof updateDetectionRuleInputSchema>,
    requestId: string | null,
  ): Promise<DetectionRuleList> {
    if (!this.canManage(workspace)) throw forbidden();
    if (!DETECTION_RULES.some((rule) => rule.key === key)) throw notFound();
    const repos = this.repos;
    await repos.securityAlerts.upsertRule(workspace.scope, key, input, principal.userId);
    await repos.audit.append({
      workspaceId: workspace.scope.workspaceId,
      actorUserId: principal.userId,
      action: 'security_alert.rule_updated',
      outcome: 'SUCCESS',
      resourceType: 'security_detection_rule',
      resourceId: null,
      requestId,
      metadata: { rule: key, ...input },
    });
    return this.rules(workspace);
  }

  /**
   * Daily counts for the monitoring page, straight from the audit log and the
   * rotation history. Whoever reads this holds `audit:read`, which already
   * opens the whole workspace's audit log, so the counts are workspace wide;
   * rotation failures are limited to environments the caller can see.
   */
  async summary(workspace: AuthorizedWorkspace, days: number): Promise<SecuritySummary> {
    const repos = this.repos;
    const now = new Date();
    const since = new Date(now.getTime() - days * DAY_MS);
    const workspaceId = workspace.scope.workspaceId;
    const visible = await loadVisibleEnvironments(repos, workspace.membership);
    const series = (actions: string[], outcomes: string[]) =>
      repos.securityAlerts.auditByDay(workspaceId, { actions, outcomes, since });
    const [denied, reveals, exports, rotationFailures, counts] = await Promise.all([
      series(['secret.access_denied', 'authz.denied', 'machine.access_denied'], []),
      series(['secret.revealed', 'secret.version_revealed', 'secret.bulk_read'], ['SUCCESS']),
      series(['secret.exported', 'integration.values_exported'], ['SUCCESS']),
      repos.rotations.failuresByDay(workspaceId, [...visible.keys()], since),
      repos.securityAlerts.counts(workspace.scope),
    ]);
    const bySeverity = Object.fromEntries(
      (['INFO', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const).map((s) => [
        s,
        counts.bySeverity.get(s) ?? 0,
      ]),
    ) as SecuritySummary['alerts']['bySeverity'];
    return {
      days,
      denied,
      reveals,
      exports,
      rotationFailures,
      alerts: {
        open: counts.byStatus.get('OPEN') ?? 0,
        acknowledged: counts.byStatus.get('ACKNOWLEDGED') ?? 0,
        resolved: counts.byStatus.get('RESOLVED') ?? 0,
        bySeverity,
      },
      generatedAt: now.toISOString(),
    };
  }

  async openCount(workspace: AuthorizedWorkspace): Promise<number> {
    const counts = await this.repos.securityAlerts.counts(workspace.scope);
    return (counts.byStatus.get('OPEN') ?? 0) + (counts.byStatus.get('ACKNOWLEDGED') ?? 0);
  }
}
