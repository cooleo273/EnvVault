import { HttpStatus, Injectable } from '@nestjs/common';
import {
  createRepositories,
  type IntegrationApprovalRecord,
  type Repositories,
  withTransaction,
} from '@envvault/database';
import {
  AUTOMATION_ERROR_CODES,
  AUTOMATION_LIMITS,
  type ApprovalStatus,
  type IntegrationApproval,
  type IntegrationApprovalList,
  NOTIFICATION_TYPES,
} from '@envvault/shared';
import { ApiException } from '../common/api-exception.js';
import { uuidV7 } from '../common/uuid-v7.js';
import { DatabaseService } from '../database/database.service.js';
import {
  EnvironmentAccessService,
  type ProjectCaller,
} from '../intelligence/environment-access.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { ruleCoversTarget } from './sync-approval.js';
import { SyncSignal } from './sync-signal.service.js';

const REVIEW = 'change_request:review';
const fail = (status: HttpStatus, code: string, message: string) =>
  new ApiException(status, code, message);
const notFound = () => fail(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Not found');

/**
 * The safe gate for sensitive runs and automation policies, not a change
 * management system: an approval is bound to one integration, target and plan
 * or policy, expires, and cannot be decided by whoever asked for it. Deciding
 * needs `change_request:review` on the target environment, so on a protected
 * environment it must be granted there directly, like every other data access.
 */
@Injectable()
export class IntegrationApprovalsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly access: EnvironmentAccessService,
    private readonly notifications: NotificationsService,
    private readonly signal: SyncSignal,
  ) {}

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  private async canReview(caller: ProjectCaller, environmentId: string): Promise<boolean> {
    const environment = await this.access.environment(caller, environmentId);
    return environment?.permissions.has(REVIEW) ?? false;
  }

  /** The rule's author cannot be the second person, whoever the run's requester is. */
  private async authors(approval: IntegrationApprovalRecord): Promise<(string | null)[]> {
    let ruleId = approval.ruleId;
    if (approval.syncJobId) {
      ruleId = (await this.repos.syncJobs.byId(approval.syncJobId))?.ruleId ?? null;
    }
    const rule = ruleId ? await this.repos.automationRules.byId(ruleId) : null;
    return [approval.requestedById, rule?.createdById ?? null, rule?.updatedById ?? null];
  }

  private async present(
    caller: ProjectCaller,
    a: IntegrationApprovalRecord,
  ): Promise<IntegrationApproval> {
    const summary = a.summary as {
      counts?: Record<string, number>;
      keys?: string[];
      truncated?: boolean;
    };
    const authors = await this.authors(a);
    const voted = a.decisions.some((d) => d.reviewerId === caller.principal.userId);
    return {
      id: a.id,
      kind: a.kind,
      status: a.status,
      integrationId: a.integrationConnectionId,
      mappingId: a.mappingId,
      environment: a.environment,
      target: a.target,
      jobId: a.syncJobId,
      ruleId: a.ruleId,
      planHash: a.subjectHash,
      summary: {
        counts: summary.counts ?? {},
        keys: summary.keys ?? [],
        truncated: summary.truncated === true,
      },
      requiredApprovals: a.requiredApprovals,
      approvals: a.decisions.filter((d) => d.decision === 'APPROVED').length,
      requestedBy: a.requestedBy,
      expiresAt: a.expiresAt.toISOString(),
      decidedAt: a.decidedAt?.toISOString() ?? null,
      createdAt: a.createdAt.toISOString(),
      decisions: a.decisions.map((d) => ({
        reviewer: d.reviewer,
        decision: d.decision,
        comment: d.comment,
        createdAt: d.createdAt.toISOString(),
      })),
      canDecide:
        a.status === 'PENDING' &&
        !voted &&
        !authors.includes(caller.principal.userId) &&
        (await this.canReview(caller, a.environmentId)),
    };
  }

  async list(caller: ProjectCaller, status?: ApprovalStatus): Promise<IntegrationApprovalList> {
    const rows = await this.repos.integrationApprovals.list(caller.project.scope, status);
    const items = await Promise.all(rows.map((row) => this.visible(caller, row)));
    return { items: items.filter((a) => a !== null) };
  }

  /** Those who manage integrations see all approvals; a reviewer sees their environments'. */
  private async visible(
    caller: ProjectCaller,
    row: IntegrationApprovalRecord,
  ): Promise<IntegrationApproval | null> {
    const allowed =
      caller.project.permissions.has('integration:read') ||
      (await this.canReview(caller, row.environmentId));
    return allowed ? this.present(caller, row) : null;
  }

  async get(caller: ProjectCaller, id: string): Promise<IntegrationApproval> {
    const row = await this.repos.integrationApprovals.get(caller.project.scope, id);
    if (!row) throw notFound();
    const found = await this.visible(caller, row);
    if (!found) throw notFound();
    return found;
  }

  async decide(
    caller: ProjectCaller,
    id: string,
    decision: 'APPROVED' | 'REJECTED',
    comment: string | undefined,
  ): Promise<IntegrationApproval> {
    const scope = caller.project.scope;
    const userId = caller.principal.userId;
    const found = await this.repos.integrationApprovals.get(scope, id);
    if (!found) throw notFound();
    if ((await this.authors(found)).includes(userId)) {
      await this.repos.audit.append({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        environmentId: found.environmentId,
        actorUserId: userId,
        action: 'integration.approval_refused',
        outcome: 'DENIED',
        resourceType: 'integration',
        resourceId: found.integrationConnectionId,
        requestId: caller.requestId,
        metadata: { approvalId: id, reason: 'requester' },
      });
      throw fail(
        HttpStatus.FORBIDDEN,
        AUTOMATION_ERROR_CODES.APPROVAL_SELF_DECISION,
        'Someone other than the requester must decide this',
      );
    }
    if (!(await this.canReview(caller, found.environmentId))) {
      throw fail(
        HttpStatus.FORBIDDEN,
        'FORBIDDEN',
        `You need ${REVIEW} on this environment to decide this`,
      );
    }
    const now = new Date();
    const outcome = await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      await repos.integrationApprovals.lock(id);
      const approval = await repos.integrationApprovals.get(scope, id);
      if (approval?.status !== 'PENDING') {
        throw fail(
          HttpStatus.CONFLICT,
          AUTOMATION_ERROR_CODES.APPROVAL_NOT_OPEN,
          'This approval is no longer open',
        );
      }
      if (approval.expiresAt.getTime() <= now.getTime()) {
        throw fail(
          HttpStatus.CONFLICT,
          AUTOMATION_ERROR_CODES.APPROVAL_EXPIRED,
          'This approval has expired',
        );
      }
      if (approval.decisions.some((d) => d.reviewerId === userId)) {
        throw fail(
          HttpStatus.CONFLICT,
          AUTOMATION_ERROR_CODES.APPROVAL_NOT_OPEN,
          'You already decided this',
        );
      }
      await repos.integrationApprovals.addDecision({
        workspaceId: scope.workspaceId,
        approvalId: id,
        reviewerId: userId,
        decision,
        comment: comment ?? null,
      });
      await repos.audit.append({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        environmentId: approval.environmentId,
        actorUserId: userId,
        action: decision === 'APPROVED' ? 'integration.approved' : 'integration.denied',
        outcome: 'SUCCESS',
        resourceType: 'integration',
        resourceId: approval.integrationConnectionId,
        requestId: caller.requestId,
        metadata: {
          approvalId: id,
          kind: approval.kind,
          jobId: approval.syncJobId,
          ruleId: approval.ruleId,
        },
      });
      if (decision === 'REJECTED') {
        await repos.integrationApprovals.settle(id, 'DENIED', now);
        if (approval.syncJobId) {
          await repos.syncJobs.cancel(approval.syncJobId, {
            now,
            errorCode: AUTOMATION_ERROR_CODES.APPROVAL_DENIED,
            errorMessage: 'A reviewer denied this run',
          });
        }
        return 'denied' as const;
      }
      const approvals = approval.decisions.filter((d) => d.decision === 'APPROVED').length + 1;
      if (approvals < approval.requiredApprovals) return 'waiting' as const;
      await repos.integrationApprovals.settle(id, 'APPROVED', now);
      if (approval.syncJobId) {
        await repos.syncJobs.approvalReleased(approval.syncJobId, now);
      } else if (approval.ruleId) {
        const rule = await repos.automationRules.byId(approval.ruleId);
        const mapping =
          rule?.mappingId && approval.mappingId
            ? await repos.integrations.getMapping(
                scope,
                rule.integrationConnectionId,
                rule.mappingId,
              )
            : null;
        // The rule may have been edited since the request; approve only what was asked.
        if (!rule || !mapping || ruleCoversTarget(rule, mapping) !== approval.subjectHash) {
          throw fail(
            HttpStatus.CONFLICT,
            AUTOMATION_ERROR_CODES.APPROVAL_NOT_OPEN,
            'The rule changed after this was requested',
          );
        }
        await repos.automationRules.grantPolicy(rule.id, {
          policyHash: ruleCoversTarget(rule, mapping),
          approvedById: userId,
          now,
          expiresAt: new Date(now.getTime() + AUTOMATION_LIMITS.maxPolicyValidityDays * 86_400_000),
        });
      }
      return 'approved' as const;
    });
    if (outcome === 'approved') await this.signal.notify();
    if (outcome !== 'waiting') {
      await this.notifications.notify({
        scope,
        type:
          outcome === 'approved'
            ? NOTIFICATION_TYPES.approvalGranted
            : NOTIFICATION_TYPES.approvalDenied,
        title: outcome === 'approved' ? 'Your request was approved' : 'Your request was denied',
        body: `${found.environment.name} to ${found.target ?? 'its target'}.`,
        path: found.syncJobId ? `integrations/jobs/${found.syncJobId}` : 'integrations/automation',
        dedupe: `integration.approval_decided:${id}`,
        users: [found.requestedById],
      });
    }
    return this.get(caller, id);
  }

  async cancel(caller: ProjectCaller, id: string): Promise<IntegrationApproval> {
    const scope = caller.project.scope;
    const now = new Date();
    await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      await repos.integrationApprovals.lock(id);
      const approval = await repos.integrationApprovals.get(scope, id);
      if (!approval) throw notFound();
      if (!(await repos.integrationApprovals.settle(id, 'CANCELLED', now))) {
        throw fail(
          HttpStatus.CONFLICT,
          AUTOMATION_ERROR_CODES.APPROVAL_NOT_OPEN,
          'This approval is no longer open',
        );
      }
      if (approval.syncJobId) {
        await repos.syncJobs.cancel(approval.syncJobId, {
          now,
          errorCode: null,
          errorMessage: 'The approval request was cancelled',
        });
      }
      await repos.audit.append({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        environmentId: approval.environmentId,
        actorUserId: caller.principal.userId,
        action: 'integration.approval_cancelled',
        outcome: 'SUCCESS',
        resourceType: 'integration',
        resourceId: approval.integrationConnectionId,
        requestId: caller.requestId,
        metadata: { approvalId: id, jobId: approval.syncJobId, ruleId: approval.ruleId },
      });
    });
    return this.get(caller, id);
  }

  /** Asks for a standing policy for one rule on a protected or Production target. */
  async requestPolicy(
    caller: ProjectCaller,
    rule: { id: string; integrationConnectionId: string },
    mapping: { id: string; environmentId: string },
    target: string,
    hash: string,
    requiredApprovals: number,
  ): Promise<IntegrationApproval> {
    const scope = caller.project.scope;
    const id = uuidV7();
    const now = new Date();
    await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      await repos.integrationApprovals.create({
        id,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        integrationConnectionId: rule.integrationConnectionId,
        environmentId: mapping.environmentId,
        mappingId: mapping.id,
        kind: 'AUTOMATION_POLICY',
        ruleId: rule.id,
        subjectHash: hash,
        target,
        summary: { counts: {}, keys: [], truncated: false },
        requiredApprovals,
        requestedById: caller.principal.userId,
        expiresAt: new Date(now.getTime() + AUTOMATION_LIMITS.policyRequestTtlHours * 3_600_000),
      });
      await repos.audit.append({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        environmentId: mapping.environmentId,
        actorUserId: caller.principal.userId,
        action: 'integration.policy_requested',
        outcome: 'SUCCESS',
        resourceType: 'integration',
        resourceId: rule.integrationConnectionId,
        requestId: caller.requestId,
        metadata: { approvalId: id, ruleId: rule.id },
      });
    });
    await this.notifications.notify({
      scope,
      type: NOTIFICATION_TYPES.approvalRequired,
      title: 'An automation policy needs your approval',
      body: `A rule wants to run against ${target} without asking each time.`,
      path: 'integrations/approvals',
      dedupe: `${NOTIFICATION_TYPES.approvalRequired}:${id}`,
      audience: { permission: REVIEW, environmentId: mapping.environmentId },
    });
    return this.get(caller, id);
  }

  /** Closes approvals nobody decided in time, and the jobs waiting on them. */
  async expire(now: Date, limit: number): Promise<number> {
    const due = await this.repos.integrationApprovals.expiredPending(now, limit);
    let expired = 0;
    for (const row of due) {
      const settled = await withTransaction(this.database.client, async (tx) => {
        const repos = createRepositories(tx);
        await repos.integrationApprovals.lock(row.id);
        if (!(await repos.integrationApprovals.settle(row.id, 'EXPIRED', now))) return false;
        if (row.syncJobId) {
          await repos.syncJobs.cancel(row.syncJobId, {
            now,
            errorCode: AUTOMATION_ERROR_CODES.APPROVAL_EXPIRED,
            errorMessage: 'Nobody decided the approval in time',
          });
        }
        await repos.audit.appendSystem({
          workspaceId: row.workspaceId,
          projectId: row.projectId,
          action: 'integration.approval_expired',
          outcome: 'FAILURE',
          resourceType: 'integration_approval',
          resourceId: row.id,
          metadata: { jobId: row.syncJobId },
        });
        return true;
      });
      if (settled) expired += 1;
    }
    return expired;
  }
}
