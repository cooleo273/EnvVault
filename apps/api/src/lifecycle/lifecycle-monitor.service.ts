import { Injectable, Logger } from '@nestjs/common';
import { createRepositories, type Repositories, type ScheduledPolicy } from '@envvault/database';
import {
  DETECTION_RULES,
  ENCRYPTION_ALERTS,
  detectionBucket,
  type DetectionRuleDefinition,
  dueWarnings,
  LIFECYCLE_DEFAULTS,
  NOTIFICATION_TYPES,
} from '@envvault/shared';
import { DatabaseService } from '../database/database.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { alertLink, effectivePolicy } from './present.js';
import { RotationService } from './rotation.service.js';
import { SecurityAlertsService } from './security-alerts.service.js';

const DAY_MS = 86_400_000;
const GROUPS_PER_RULE = 100;

/**
 * The periodic half of the lifecycle: what is due, what is about to end, and
 * what the audit log shows.
 *
 * Detection rules count audit events per actor in a bounded window. A match
 * is a SIGNAL alert, worded as a reason to look. Nothing here revokes,
 * blocks or changes access: a count over a threshold proves nothing.
 */
@Injectable()
export class LifecycleMonitor {
  private readonly logger = new Logger(LifecycleMonitor.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly rotations: RotationService,
    private readonly alerts: SecurityAlertsService,
    private readonly notifications: NotificationsService,
  ) {}

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  /**
   * Queues rotations for policies that asked for it. One per slot: the slot is
   * the due date itself, so a pass that runs twice, or a rotation that failed,
   * does not start another for the same date.
   */
  async scheduleDue(now: Date, limit: number): Promise<number> {
    const lead = new Date(now.getTime() + LIFECYCLE_DEFAULTS.autoRotateLeadDays * DAY_MS);
    let queued = 0;
    for (const due of await this.repos.lifecycle.dueAutoRotations(now, lead, limit)) {
      const { policy } = due;
      const elapsed = policy.nextRotationAt !== null && policy.nextRotationAt <= now;
      const slot = elapsed ? policy.nextRotationAt : policy.expiresAt;
      if (!slot) continue;
      const started = await this.rotations.requestScheduled(
        due,
        elapsed ? 'SCHEDULED' : 'EXPIRING',
        slot.toISOString(),
      );
      if (started) queued += 1;
    }
    return queued;
  }

  private people(due: ScheduledPolicy): (string | null)[] {
    const { policy } = due;
    return [policy.ownerUserId, ...policy.notifyUserIds, policy.updatedById ?? policy.createdById];
  }

  /**
   * One warning per threshold and expiry date. The thresholds come from the
   * policy, then the environment, then the built in ones.
   */
  async warnExpiring(now: Date, limit: number): Promise<number> {
    const repos = this.repos;
    const horizon = new Date(now.getTime() + 366 * DAY_MS);
    let sent = 0;
    for (const due of await repos.lifecycle.expiringPolicies(now, horizon, limit)) {
      const { policy } = due;
      if (!policy.expiresAt) continue;
      const thresholds = effectivePolicy(
        policy,
        {
          warningDays: due.environmentWarningDays,
          rotationIntervalDays: due.environmentIntervalDays,
          requireApproval: due.environmentRequiresApproval,
        },
        { isProtected: due.isProtected, requiredApprovals: 0 },
      ).warningDays;
      const reached = dueWarnings(
        { expiresAt: policy.expiresAt, warningDays: thresholds, warned: policy.warnedDays },
        now,
      );
      if (reached.length === 0) continue;
      // Thresholds passed while nobody looked are announced once, as the narrowest of them.
      const threshold = Math.min(...reached);
      const daysLeft = Math.max(
        0,
        Math.ceil((policy.expiresAt.getTime() - now.getTime()) / DAY_MS),
      );
      await repos.lifecycle.markWarned(policy.id, reached);
      await this.alerts.raise({
        workspaceId: policy.workspaceId,
        type: 'credential.expiring',
        kind: 'EVENT',
        severity: threshold <= 1 ? 'HIGH' : threshold <= 7 ? 'MEDIUM' : 'LOW',
        title: `${due.secretKey} expires in ${String(daysLeft)} days`,
        detail: { secretKey: due.secretKey, daysLeft },
        dedupeKey: `credential.expiring:${policy.secretId}:${policy.expiresAt.toISOString()}:${String(threshold)}`,
        projectId: due.projectId,
        environmentId: due.environmentId,
        secretId: policy.secretId,
        notify: this.people(due),
        now,
      });
      await this.notifications.notify({
        scope: { workspaceId: policy.workspaceId, projectId: due.projectId },
        type: NOTIFICATION_TYPES.credentialExpiring,
        title: 'A credential expires soon',
        body: `${due.secretKey}: ${String(daysLeft)} days left`,
        path: `environments/${due.environmentId}/lifecycle/${policy.secretId}`,
        dedupe: `expiring:${policy.secretId}:${policy.expiresAt.toISOString()}:${String(threshold)}`,
        users: this.people(due),
      });
      sent += 1;
    }
    return sent;
  }

  /** Once per expiry date, when it has passed. */
  async announceExpired(now: Date, limit: number): Promise<number> {
    const repos = this.repos;
    let sent = 0;
    for (const due of await repos.lifecycle.newlyExpired(now, limit)) {
      const { policy } = due;
      if (!policy.expiresAt) continue;
      if (!(await repos.lifecycle.markExpiredNotified(policy.id, now))) continue;
      await this.alerts.raise({
        workspaceId: policy.workspaceId,
        type: 'credential.expired',
        kind: 'EVENT',
        severity: 'HIGH',
        title: `${due.secretKey} reached its recorded expiry`,
        detail: { secretKey: due.secretKey, daysLeft: 0 },
        dedupeKey: `credential.expired:${policy.secretId}:${policy.expiresAt.toISOString()}`,
        projectId: due.projectId,
        environmentId: due.environmentId,
        secretId: policy.secretId,
        notify: this.people(due),
        now,
      });
      await this.notifications.notify({
        scope: { workspaceId: policy.workspaceId, projectId: due.projectId },
        type: NOTIFICATION_TYPES.credentialExpired,
        title: 'A credential reached its recorded expiry',
        body: due.secretKey,
        path: `environments/${due.environmentId}/lifecycle/${policy.secretId}`,
        dedupe: `expired:${policy.secretId}:${policy.expiresAt.toISOString()}`,
        users: this.people(due),
      });
      sent += 1;
    }
    return sent;
  }

  private async evaluate(
    rule: DetectionRuleDefinition,
    settings: {
      threshold: number;
      windowMinutes: number;
      severity: DetectionRuleDefinition['severity'];
    },
    target: { only: string } | { except: string[] },
    now: Date,
  ): Promise<number> {
    const repos = this.repos;
    const groups = await repos.securityAlerts.auditGroups({
      actions: rule.actions,
      outcomes: rule.outcomes,
      since: new Date(now.getTime() - settings.windowMinutes * 60_000),
      threshold: settings.threshold,
      perEnvironment: rule.perEnvironment,
      limit: GROUPS_PER_RULE,
      ...target,
    });
    let raised = 0;
    for (const group of groups) {
      // Sign in failures carry no workspace: they are shown to each workspace the person belongs to.
      const workspaces = group.workspaceId
        ? [group.workspaceId]
        : group.actorUserId && 'except' in target
          ? (await repos.securityAlerts.workspacesOf(group.actorUserId)).filter(
              (id) => !target.except.includes(id),
            )
          : [];
      const actor = group.actorUserId ?? group.actorServiceIdentityId ?? 'unknown';
      const bucket = detectionBucket(group.lastAt, settings.windowMinutes);
      for (const workspaceId of workspaces) {
        const id = await this.alerts.raise({
          workspaceId,
          type: rule.key,
          kind: 'SIGNAL',
          severity: settings.severity,
          title: rule.title,
          detail: {
            count: group.count,
            threshold: settings.threshold,
            windowMinutes: settings.windowMinutes,
            serviceIdentityId: group.actorServiceIdentityId,
          },
          dedupeKey: `${rule.key}:${actor}:${group.environmentId ?? 'all'}:${String(bucket)}`,
          projectId: group.projectId,
          environmentId: group.environmentId,
          subjectUserId: group.actorUserId,
          now,
        });
        if (id) raised += 1;
      }
    }
    return raised;
  }

  /**
   * Raises an alert for each workspace whose reads or writes failed because
   * the key provider was down or refused access. Counted from the audit
   * trail, so every API instance sees the same total.
   */
  async encryptionAlerts(now: Date): Promise<number> {
    const { windowMinutes, unavailable, denied, pending } = ENCRYPTION_ALERTS;
    const alerts = [unavailable, denied, pending];
    let raised = 0;
    try {
      const counts = await this.repos.securityAlerts.auditCountsByWorkspace({
        actions: alerts.map((a) => a.action),
        since: new Date(now.getTime() - windowMinutes * 60_000),
        limit: GROUPS_PER_RULE,
      });
      for (const row of counts) {
        const alert = alerts.find((a) => a.action === row.action);
        if (!alert || row.count < alert.threshold) continue;
        const id = await this.alerts.raise({
          workspaceId: row.workspaceId,
          type: alert.type,
          kind: 'EVENT',
          severity: alert.severity,
          title: alert.title,
          detail: { count: row.count, errorCode: alert.action },
          dedupeKey: `${alert.type}:${String(detectionBucket(row.lastAt, windowMinutes))}`,
          now,
        });
        if (id) raised += 1;
      }
    } catch (error) {
      this.logger.warn(
        `Key provider alerts not evaluated (${error instanceof Error ? error.name : 'unknown'})`,
      );
    }
    return raised;
  }

  /** Evaluates every rule: once with the defaults, and once per workspace that changed them. */
  async detect(now: Date): Promise<number> {
    const repos = this.repos;
    let raised = 0;
    for (const rule of DETECTION_RULES) {
      try {
        const custom = await repos.securityAlerts.customRules(rule.key);
        raised += await this.evaluate(
          rule,
          rule,
          { except: custom.map((c) => c.workspaceId) },
          now,
        );
        for (const own of custom) {
          if (!own.enabled) continue;
          raised += await this.evaluate(rule, own, { only: own.workspaceId }, now);
        }
      } catch (error) {
        this.logger.warn(
          `Detection rule ${rule.key} not evaluated (${error instanceof Error ? error.name : 'unknown'})`,
        );
      }
    }
    return raised;
  }

  /** Open alerts nobody acknowledged in time are announced once more, to the alert managers. */
  async escalate(now: Date, limit: number): Promise<number> {
    const repos = this.repos;
    let escalated = 0;
    for (const alert of await repos.securityAlerts.dueEscalation(
      now,
      LIFECYCLE_DEFAULTS.escalateAfterHours,
      limit,
    )) {
      if (!(await repos.securityAlerts.markEscalated(alert.id, now))) continue;
      escalated += 1;
      const managers = await repos.securityAlerts.holdersOf(
        alert.workspaceId,
        'security_alert:manage',
      );
      await this.notifications.notifyUsers({
        workspaceId: alert.workspaceId,
        type: NOTIFICATION_TYPES.securityAlertEscalated,
        title: 'A security alert is still open',
        body: alert.title,
        link: alertLink(alert),
        dedupe: `alert:${alert.id}:escalated`,
        users: [...managers, alert.assigneeId],
      });
    }
    return escalated;
  }
}
