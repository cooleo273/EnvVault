import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  type AutomationRuleRecord,
  createAuthorizedEnvironmentScope,
  createAuthorizedProjectScope,
  createRepositories,
  getConstraintViolation,
  type MappingRecord,
  type Repositories,
  withTransaction,
} from '@envvault/database';
import {
  AUTOMATION_ERROR_CODES,
  AUTOMATION_LIMITS,
  type AutomationRule,
  type AutomationRuleList,
  type AutomationTrigger,
  type createAutomationRuleInputSchema,
  type IntegrationApproval,
  INTEGRATION_LIMITS,
  NOTIFICATION_TYPES,
  providerSupports,
  type SyncJob,
  type updateAutomationRuleInputSchema,
} from '@envvault/shared';
import type { z } from 'zod';
import { ApiException } from '../common/api-exception.js';
import { uuidV7 } from '../common/uuid-v7.js';
import { DatabaseService } from '../database/database.service.js';
import {
  EnvironmentAccessService,
  type ProjectCaller,
} from '../intelligence/environment-access.service.js';
import { hourBucket, NotificationsService } from '../notifications/notifications.service.js';
import { backgroundCaller, backgroundEnvironment } from './actor-access.js';
import { IntegrationApprovalsService } from './integration-approvals.service.js';
import { IntegrationHealthService } from './integration-health.service.js';
import { IntegrationSyncService } from './integration-sync.service.js';
import { IntegrationsService } from './integrations.service.js';
import { ruleCoversTarget } from './sync-approval.js';
import { isProductionTarget, policyIsActive, targetLabel } from './sync-gates.js';
import { SyncSignal } from './sync-signal.service.js';

const fail = (status: HttpStatus, code: string, message: string) =>
  new ApiException(status, code, message);
const notFound = () => fail(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Not found');
const iso = (d: Date | null) => d?.toISOString() ?? null;

const SYNC_TRIGGERS: AutomationTrigger[] = ['MANUAL', 'SCHEDULE', 'SECRET_UPDATE'];

export function firstEvaluation(
  trigger: AutomationTrigger,
  intervalMinutes: number | null,
  now: Date,
): Date | null {
  if (trigger === 'MANUAL') return null;
  const minutes =
    trigger === 'SECRET_UPDATE' ? AUTOMATION_LIMITS.secretUpdatePollMinutes : intervalMinutes;
  return new Date(now.getTime() + (minutes ?? AUTOMATION_LIMITS.minIntervalMinutes) * 60_000);
}

/**
 * Automation rules and their evaluation. A rule is a standing request, never a
 * grant: creating one needs what a run needs, and each run is authorized again
 * as its creator. Evaluation is level triggered (it looks at what is pending
 * now), so a missed tick or a restart costs a delay, not a lost update.
 */
@Injectable()
export class AutomationService {
  private readonly logger = new Logger(AutomationService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly integrations: IntegrationsService,
    private readonly access: EnvironmentAccessService,
    private readonly sync: IntegrationSyncService,
    private readonly health: IntegrationHealthService,
    private readonly approvals: IntegrationApprovalsService,
    private readonly notifications: NotificationsService,
    private readonly signal: SyncSignal,
  ) {}

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  private sensitive(rule: AutomationRuleRecord): boolean {
    const m = rule.mapping;
    if (!m || !SYNC_TRIGGERS.includes(rule.trigger)) return false;
    return m.environment.isProtected || isProductionTarget(m);
  }

  private async fullMapping(rule: AutomationRuleRecord): Promise<MappingRecord | null> {
    if (!rule.mappingId) return null;
    return this.repos.integrations.getMapping(
      createAuthorizedProjectScope(rule.workspaceId, rule.projectId),
      rule.integrationConnectionId,
      rule.mappingId,
    );
  }

  private async present(rule: AutomationRuleRecord, now = new Date()): Promise<AutomationRule> {
    const mapping = await this.fullMapping(rule);
    const active = mapping ? policyIsActive(rule, ruleCoversTarget(rule, mapping), now) : false;
    return {
      id: rule.id,
      name: rule.name,
      integrationId: rule.integrationConnectionId,
      mappingId: rule.mappingId,
      source: rule.mapping?.environment ?? null,
      target: rule.mapping ? targetLabel(rule.mapping) : null,
      trigger: rule.trigger,
      enabled: rule.enabled,
      intervalMinutes: rule.intervalMinutes,
      failurePolicy: rule.failurePolicy,
      consecutiveFailures: rule.consecutiveFailures,
      pausedAt: iso(rule.pausedAt),
      pausedReason: rule.pausedReason,
      lastEvaluatedAt: iso(rule.lastEvaluatedAt),
      nextEvaluationAt: rule.enabled && !rule.pausedAt ? iso(rule.nextEvaluationAt) : null,
      lastJobId: rule.lastJobId,
      policy: {
        required: this.sensitive(rule),
        active,
        approvedBy: active ? rule.policyApprovedBy : null,
        expiresAt: active ? iso(rule.policyExpiresAt) : null,
      },
      createdBy: rule.createdBy,
      createdAt: rule.createdAt.toISOString(),
      updatedAt: rule.updatedAt.toISOString(),
    };
  }

  async list(caller: ProjectCaller): Promise<AutomationRuleList> {
    const rows = await this.repos.automationRules.list(caller.project.scope);
    return { items: await Promise.all(rows.map((r) => this.present(r))) };
  }

  private async rule(caller: ProjectCaller, id: string): Promise<AutomationRuleRecord> {
    const rule = await this.repos.automationRules.get(caller.project.scope, id);
    if (!rule) throw notFound();
    return rule;
  }

  async get(caller: ProjectCaller, id: string): Promise<AutomationRule> {
    return this.present(await this.rule(caller, id));
  }

  /** A rule may not ask for more than its author could do by hand right now. */
  private async requireAuthority(
    caller: ProjectCaller,
    trigger: AutomationTrigger,
    environmentId: string,
  ): Promise<void> {
    const environment = await this.access.environment(caller, environmentId);
    if (!environment) throw notFound();
    const needed = SYNC_TRIGGERS.includes(trigger)
      ? ['secret:read', 'secret:export']
      : ['secret:list'];
    const missing = needed.filter((p) => !environment.permissions.has(p));
    if (missing.length > 0) {
      throw fail(
        HttpStatus.FORBIDDEN,
        'FORBIDDEN',
        `You need ${missing.join(' and ')} on this environment`,
      );
    }
  }

  async create(
    caller: ProjectCaller,
    input: z.output<typeof createAutomationRuleInputSchema>,
  ): Promise<AutomationRule> {
    const scope = caller.project.scope;
    const connection = await this.integrations.connection(caller, input.integrationId);
    const capability =
      input.trigger === 'HEALTH_CHECK'
        ? 'credentialHealthChecks'
        : input.trigger === 'RECONCILIATION'
          ? 'reconciliation'
          : 'outboundSync';
    if (!providerSupports('vercel', capability)) {
      throw fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        AUTOMATION_ERROR_CODES.CAPABILITY_UNSUPPORTED,
        'This provider cannot do that',
      );
    }
    let mappingId: string | null = null;
    if (input.mappingId && input.trigger !== 'HEALTH_CHECK') {
      const mapping = await this.repos.integrations.getMapping(
        scope,
        connection.id,
        input.mappingId,
      );
      if (!mapping || mapping.environment.deletedAt) throw notFound();
      await this.requireAuthority(caller, input.trigger, mapping.environment.id);
      mappingId = mapping.id;
    }
    if ((await this.repos.automationRules.count(scope)) >= AUTOMATION_LIMITS.maxRulesPerProject) {
      throw fail(
        HttpStatus.CONFLICT,
        AUTOMATION_ERROR_CODES.RULE_LIMIT_REACHED,
        `A project can have at most ${String(AUTOMATION_LIMITS.maxRulesPerProject)} rules`,
      );
    }
    const id = uuidV7();
    const now = new Date();
    const intervalMinutes = input.intervalMinutes ?? null;
    try {
      await withTransaction(this.database.client, async (tx) => {
        const repos = createRepositories(tx);
        await repos.automationRules.create(scope, {
          id,
          integrationConnectionId: connection.id,
          mappingId,
          trigger: input.trigger,
          name: input.name,
          intervalMinutes,
          failurePolicy: input.failurePolicy,
          enabled: input.enabled,
          createdById: caller.principal.userId,
          nextEvaluationAt: input.enabled
            ? firstEvaluation(input.trigger, intervalMinutes, now)
            : null,
        });
        await repos.audit.append({
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          actorUserId: caller.principal.userId,
          action: 'integration.rule_created',
          outcome: 'SUCCESS',
          resourceType: 'integration',
          resourceId: connection.id,
          requestId: caller.requestId,
          metadata: { ruleId: id, trigger: input.trigger, mappingId, enabled: input.enabled },
        });
      });
    } catch (error) {
      if (getConstraintViolation(error)?.kind === 'unique') {
        throw fail(
          HttpStatus.CONFLICT,
          AUTOMATION_ERROR_CODES.RULE_NAME_TAKEN,
          'A rule with this name exists in this project',
        );
      }
      throw error;
    }
    return this.get(caller, id);
  }

  async update(
    caller: ProjectCaller,
    id: string,
    input: z.output<typeof updateAutomationRuleInputSchema>,
  ): Promise<AutomationRule> {
    const scope = caller.project.scope;
    const rule = await this.rule(caller, id);
    if (input.intervalMinutes !== undefined && rule.intervalMinutes === null) {
      throw fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'VALIDATION_FAILED',
        'This trigger does not run on an interval',
      );
    }
    if (rule.mapping && input.enabled) {
      await this.requireAuthority(caller, rule.trigger, rule.mapping.environment.id);
    }
    const enabled = input.enabled ?? rule.enabled;
    const intervalMinutes = input.intervalMinutes ?? rule.intervalMinutes;
    const now = new Date();
    try {
      await withTransaction(this.database.client, async (tx) => {
        const repos = createRepositories(tx);
        await repos.automationRules.update(
          scope,
          id,
          {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.intervalMinutes !== undefined
              ? { intervalMinutes: input.intervalMinutes }
              : {}),
            ...(input.failurePolicy !== undefined ? { failurePolicy: input.failurePolicy } : {}),
            enabled,
            nextEvaluationAt: enabled ? firstEvaluation(rule.trigger, intervalMinutes, now) : null,
          },
          caller.principal.userId,
        );
        await repos.audit.append({
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          actorUserId: caller.principal.userId,
          action: 'integration.rule_updated',
          outcome: 'SUCCESS',
          resourceType: 'integration',
          resourceId: rule.integrationConnectionId,
          requestId: caller.requestId,
          metadata: { ruleId: id, enabled, policyCleared: rule.policyHash !== null },
        });
      });
    } catch (error) {
      if (getConstraintViolation(error)?.kind === 'unique') {
        throw fail(
          HttpStatus.CONFLICT,
          AUTOMATION_ERROR_CODES.RULE_NAME_TAKEN,
          'A rule with this name exists in this project',
        );
      }
      throw error;
    }
    return this.get(caller, id);
  }

  async delete(caller: ProjectCaller, id: string): Promise<void> {
    const scope = caller.project.scope;
    const rule = await this.rule(caller, id);
    await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      await repos.automationRules.delete(scope, id);
      await repos.audit.append({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorUserId: caller.principal.userId,
        action: 'integration.rule_deleted',
        outcome: 'SUCCESS',
        resourceType: 'integration',
        resourceId: rule.integrationConnectionId,
        requestId: caller.requestId,
        metadata: { ruleId: id },
      });
    });
  }

  /** Queues a saved rule's sync now, as the person asking. */
  async runNow(caller: ProjectCaller, id: string): Promise<SyncJob> {
    const rule = await this.rule(caller, id);
    if (!rule.mappingId || !rule.mapping || !SYNC_TRIGGERS.includes(rule.trigger)) {
      throw fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        AUTOMATION_ERROR_CODES.CAPABILITY_UNSUPPORTED,
        'This rule does not run a synchronisation',
      );
    }
    await this.requireAuthority(caller, rule.trigger, rule.mapping.environment.id);
    const jobId = uuidV7();
    const created = await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      const inserted = await repos.syncJobs.createIfAbsent({
        id: jobId,
        workspaceId: rule.workspaceId,
        projectId: rule.projectId,
        integrationConnectionId: rule.integrationConnectionId,
        environmentId: rule.mapping?.environment.id ?? '',
        mappingId: rule.mappingId ?? '',
        status: 'QUEUED',
        trigger: 'SCHEDULED',
        requestedById: caller.principal.userId,
        ruleId: rule.id,
        idempotencyKey: `rule:${rule.id}:run:${jobId}`,
        reason: `Run of ${rule.name}`,
      });
      if (inserted) await repos.automationRules.recordJob(rule.id, jobId);
      return inserted;
    });
    if (!created) {
      throw fail(
        HttpStatus.CONFLICT,
        'SYNC_IN_PROGRESS',
        'A synchronisation of this mapping is already running',
      );
    }
    await this.signal.notify();
    return this.sync.job(caller, jobId);
  }

  async requestPolicy(caller: ProjectCaller, id: string): Promise<IntegrationApproval> {
    const rule = await this.rule(caller, id);
    const mapping = await this.fullMapping(rule);
    if (!mapping || !this.sensitive(rule)) {
      throw fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'VALIDATION_FAILED',
        'Only a sync rule on a protected or Production target needs a policy',
      );
    }
    const stored = await this.repos.environments.getDetail(
      createAuthorizedEnvironmentScope(rule.workspaceId, rule.projectId, mapping.environment.id),
    );
    try {
      return await this.approvals.requestPolicy(
        caller,
        { id: rule.id, integrationConnectionId: rule.integrationConnectionId },
        { id: mapping.id, environmentId: mapping.environment.id },
        targetLabel(mapping),
        ruleCoversTarget(rule, mapping),
        Math.max(1, stored?.requiredApprovals ?? 0),
      );
    } catch (error) {
      if (getConstraintViolation(error)?.constraint === 'integration_approvals_open_rule_key') {
        throw fail(
          HttpStatus.CONFLICT,
          AUTOMATION_ERROR_CODES.APPROVAL_NOT_OPEN,
          'A policy request for this rule is already open',
        );
      }
      throw error;
    }
  }

  /* -------------------------------------------------------------- evaluation */

  /** Variables whose current version has not been copied, as a stable fingerprint. */
  private async pendingFingerprint(
    repos: Repositories,
    rule: AutomationRuleRecord,
  ): Promise<string | null> {
    const environmentId = rule.mapping?.environment.id;
    if (!environmentId || !rule.mappingId) return null;
    const scope = createAuthorizedEnvironmentScope(rule.workspaceId, rule.projectId, environmentId);
    const source = (
      await repos.secretBulk.variables(scope, INTEGRATION_LIMITS.maxSyncVariables)
    ).filter((v) => !v.deleted && v.currentVersionId !== null);
    const managed = new Map(
      (await repos.integrations.managedVariables(rule.mappingId)).map((m) => [
        m.key,
        m.secretVersionId,
      ]),
    );
    const pending = source
      .filter((v) => managed.get(v.key) !== v.currentVersionId)
      .map((v) => `${v.key}:${String(v.currentVersionId)}`)
      .sort();
    if (pending.length === 0) return null;
    return createHash('sha256').update(pending.join('\n')).digest('hex').slice(0, 32);
  }

  /**
   * Takes due rules one at a time. The slot and the job are one transaction, so
   * a crash either leaves the rule due or the job queued, and the idempotency
   * key means a second scheduler cannot queue the same slot.
   */
  async evaluateDue(now: Date, limit: number): Promise<number> {
    let evaluated = 0;
    for (let i = 0; i < limit; i += 1) {
      const followUp = await withTransaction(this.database.client, async (tx) => {
        const repos = createRepositories(tx);
        const due = await repos.automationRules.claimDue(now);
        if (!due) return null;
        const rule = await repos.automationRules.byId(due.id);
        if (!rule) return { rule: null };
        const scope = createAuthorizedProjectScope(rule.workspaceId, rule.projectId);
        const connection = await repos.integrations.getConnection(
          scope,
          rule.integrationConnectionId,
        );
        if (!connection || connection.disconnectedAt) return { rule: null };
        if (rule.trigger === 'RECONCILIATION' || rule.trigger === 'HEALTH_CHECK') return { rule };
        // A broken connection is reported by its health checks; no job would succeed.
        if (connection.status !== 'ACTIVE' || !rule.mappingId || !rule.mapping) {
          return { rule: null };
        }
        let key: string;
        if (rule.trigger === 'SECRET_UPDATE') {
          const fingerprint = await this.pendingFingerprint(repos, rule);
          if (!fingerprint) return { rule: null };
          key = `rule:${rule.id}:v:${fingerprint}`;
        } else {
          key = `rule:${rule.id}:${String(due.slot.getTime())}`;
        }
        const jobId = uuidV7();
        const queued = await repos.syncJobs.createIfAbsent({
          id: jobId,
          workspaceId: rule.workspaceId,
          projectId: rule.projectId,
          integrationConnectionId: rule.integrationConnectionId,
          environmentId: rule.mapping.environment.id,
          mappingId: rule.mappingId,
          status: 'QUEUED',
          trigger: rule.trigger === 'SECRET_UPDATE' ? 'SECRET_CHANGED' : 'SCHEDULED',
          requestedById: rule.createdById,
          ruleId: rule.id,
          idempotencyKey: key,
          reason: `Automation rule ${rule.name}`,
        });
        if (queued) await repos.automationRules.recordJob(rule.id, jobId);
        return { rule: null, queued };
      });
      if (!followUp) break;
      evaluated += 1;
      if ('queued' in followUp && followUp.queued) await this.signal.notify();
      if (followUp.rule) await this.checkFor(followUp.rule, now);
    }
    return evaluated;
  }

  private async checkFor(rule: AutomationRuleRecord, now: Date): Promise<void> {
    const repos = this.repos;
    const scope = createAuthorizedProjectScope(rule.workspaceId, rule.projectId);
    const connection = await repos.integrations.getConnection(scope, rule.integrationConnectionId);
    if (!connection) return;
    if (rule.trigger === 'HEALTH_CHECK') {
      await this.health.run(scope, connection, 'rule');
      return;
    }
    const failed = async (code: string) => {
      const failures = await repos.automationRules.recordResult(rule.id, false);
      await this.notifications.notify({
        scope,
        type: NOTIFICATION_TYPES.reconciliationFailed,
        title: 'A scheduled drift check failed',
        body: `${rule.name} could not compare the provider (${code}).`,
        path: 'integrations/automation',
        dedupe: `${NOTIFICATION_TYPES.reconciliationFailed}:${rule.id}:${String(hourBucket(now))}`,
        users: [rule.createdById],
      });
      if (failures >= 3 && rule.failurePolicy === 'PAUSE_RULE') {
        await repos.automationRules.pause(rule.id, code, now);
      }
    };
    const mapping = await this.fullMapping(rule);
    const caller = rule.createdById
      ? await backgroundCaller(
          repos,
          rule.workspaceId,
          rule.projectId,
          rule.createdById,
          `rule-${rule.id}`,
        )
      : null;
    const environment =
      caller && mapping ? await backgroundEnvironment(repos, caller, mapping.environment.id) : null;
    if (!caller || !mapping || !environment?.permissions.has('secret:list')) {
      await failed(AUTOMATION_ERROR_CODES.ACTOR_NOT_AUTHORIZED);
      return;
    }
    try {
      const client = await this.integrations.client(scope, connection);
      const report = await this.sync.driftOf(caller, connection.id, mapping, environment, client);
      await repos.automationRules.recordResult(rule.id, true);
      if (report.status !== 'NO_DRIFT_DETECTED') {
        await this.notifications.notify({
          scope,
          type: NOTIFICATION_TYPES.driftDetected,
          title: 'Drift found in an integration',
          body: `${rule.name} found differences with ${targetLabel(mapping)}. Open a reconciliation preview.`,
          path: 'integrations/automation',
          dedupe: `${NOTIFICATION_TYPES.driftDetected}:${rule.id}:${String(hourBucket(now))}`,
          users: [rule.createdById],
        });
      }
    } catch (error) {
      if (error instanceof ApiException) await failed(error.code);
      else {
        this.logger.warn('Scheduled drift check failed unexpectedly');
        await failed('FAILED');
      }
    }
  }
}
