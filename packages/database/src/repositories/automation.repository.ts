import type { DbClient } from '../client.js';
import type {
  ApprovalDecision,
  AutomationFailurePolicy,
  AutomationTrigger,
  IntegrationApprovalStatus,
  Prisma,
} from '../generated/prisma/client.js';
import type { ProjectScope } from '../scope.js';

const userRef = { select: { id: true, email: true, displayName: true } } as const;

const ruleSelect = {
  id: true,
  workspaceId: true,
  projectId: true,
  integrationConnectionId: true,
  mappingId: true,
  name: true,
  trigger: true,
  enabled: true,
  intervalMinutes: true,
  failurePolicy: true,
  consecutiveFailures: true,
  pausedAt: true,
  pausedReason: true,
  lastEvaluatedAt: true,
  nextEvaluationAt: true,
  lastJobId: true,
  policyHash: true,
  policyExpiresAt: true,
  policyApprovedById: true,
  createdById: true,
  updatedById: true,
  createdAt: true,
  updatedAt: true,
  createdBy: userRef,
  policyApprovedBy: userRef,
  mapping: {
    select: {
      id: true,
      target: true,
      gitBranch: true,
      customEnvironmentSlug: true,
      environment: { select: { id: true, name: true, isProtected: true } },
    },
  },
} as const;

export type AutomationRuleRecord = Prisma.IntegrationAutomationRuleGetPayload<{
  select: typeof ruleSelect;
}>;

export interface RuleFields {
  name: string;
  intervalMinutes: number | null;
  failurePolicy: AutomationFailurePolicy;
  enabled: boolean;
}

/**
 * Automation rules. Reads are scoped to a project; the scheduler claims due
 * rules across the database, which is why `claimDue` takes no scope.
 */
export class AutomationRuleRepository {
  constructor(private readonly db: DbClient) {}

  async count(scope: ProjectScope): Promise<number> {
    return this.db.integrationAutomationRule.count({
      where: { workspaceId: scope.workspaceId, projectId: scope.projectId },
    });
  }

  async countEnabled(scope: ProjectScope): Promise<number> {
    return this.db.integrationAutomationRule.count({
      where: {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        enabled: true,
        pausedAt: null,
      },
    });
  }

  async countForConnection(connectionId: string): Promise<number> {
    return this.db.integrationAutomationRule.count({
      where: { integrationConnectionId: connectionId },
    });
  }

  async create(
    scope: ProjectScope,
    input: RuleFields & {
      id: string;
      integrationConnectionId: string;
      mappingId: string | null;
      trigger: AutomationTrigger;
      createdById: string;
      nextEvaluationAt: Date | null;
    },
  ): Promise<void> {
    await this.db.integrationAutomationRule.create({
      data: {
        ...input,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        updatedById: input.createdById,
      },
    });
  }

  async list(scope: ProjectScope): Promise<AutomationRuleRecord[]> {
    return this.db.integrationAutomationRule.findMany({
      where: { workspaceId: scope.workspaceId, projectId: scope.projectId },
      select: ruleSelect,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  }

  async get(scope: ProjectScope, id: string): Promise<AutomationRuleRecord | null> {
    return this.db.integrationAutomationRule.findFirst({
      where: { id, workspaceId: scope.workspaceId, projectId: scope.projectId },
      select: ruleSelect,
    });
  }

  async byId(id: string): Promise<AutomationRuleRecord | null> {
    return this.db.integrationAutomationRule.findUnique({ where: { id }, select: ruleSelect });
  }

  /** Editing a rule always clears its policy: what was approved is no longer what would run. */
  async update(
    scope: ProjectScope,
    id: string,
    patch: Partial<RuleFields> & { nextEvaluationAt?: Date | null },
    updatedById: string,
  ): Promise<boolean> {
    const result = await this.db.integrationAutomationRule.updateMany({
      where: { id, workspaceId: scope.workspaceId, projectId: scope.projectId },
      data: {
        ...patch,
        updatedById,
        policyHash: null,
        policyApprovedById: null,
        policyApprovedAt: null,
        policyExpiresAt: null,
        pausedAt: null,
        pausedReason: null,
        consecutiveFailures: 0,
      },
    });
    return result.count === 1;
  }

  async delete(scope: ProjectScope, id: string): Promise<boolean> {
    const result = await this.db.integrationAutomationRule.deleteMany({
      where: { id, workspaceId: scope.workspaceId, projectId: scope.projectId },
    });
    return result.count === 1;
  }

  /**
   * Takes one due rule and moves its next evaluation forward in one statement,
   * so two schedulers cannot take the same slot. Returns the slot taken: job
   * idempotency keys are derived from it.
   */
  async claimDue(now: Date): Promise<{ id: string; slot: Date } | null> {
    const rows = await this.db.$queryRaw<{ id: string; slot: Date }[]>`
      WITH next AS (
        SELECT r."id", r."next_evaluation_at" AS slot FROM "integration_automation_rules" r
        WHERE r."enabled" AND r."paused_at" IS NULL AND r."next_evaluation_at" <= ${now}
        ORDER BY r."next_evaluation_at", r."id"
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE "integration_automation_rules" r
      SET "next_evaluation_at" = ${now}::timestamptz
            + make_interval(mins => COALESCE(r."interval_minutes", 5)),
          "last_evaluated_at" = ${now},
          "updated_at" = ${now}
      FROM next WHERE r."id" = next."id"
      RETURNING r."id", next.slot`;
    return rows[0] ?? null;
  }

  async recordJob(id: string, jobId: string): Promise<void> {
    await this.db.integrationAutomationRule.update({
      where: { id },
      data: { lastJobId: jobId },
    });
  }

  async recordResult(id: string, succeeded: boolean): Promise<number> {
    const row = await this.db.integrationAutomationRule.update({
      where: { id },
      data: { consecutiveFailures: succeeded ? 0 : { increment: 1 } },
      select: { consecutiveFailures: true },
    });
    return row.consecutiveFailures;
  }

  async pause(id: string, reason: string, now: Date): Promise<void> {
    await this.db.integrationAutomationRule.update({
      where: { id },
      data: { pausedAt: now, pausedReason: reason },
    });
  }

  async grantPolicy(
    id: string,
    input: { policyHash: string; approvedById: string; now: Date; expiresAt: Date },
  ): Promise<void> {
    await this.db.integrationAutomationRule.update({
      where: { id },
      data: {
        policyHash: input.policyHash,
        policyApprovedById: input.approvedById,
        policyApprovedAt: input.now,
        policyExpiresAt: input.expiresAt,
      },
    });
  }
}

const approvalSelect = {
  id: true,
  workspaceId: true,
  projectId: true,
  integrationConnectionId: true,
  environmentId: true,
  mappingId: true,
  kind: true,
  status: true,
  syncJobId: true,
  ruleId: true,
  subjectHash: true,
  target: true,
  summary: true,
  requiredApprovals: true,
  requestedById: true,
  expiresAt: true,
  decidedAt: true,
  createdAt: true,
  requestedBy: userRef,
  environment: { select: { id: true, name: true, isProtected: true } },
  decisions: {
    select: {
      decision: true,
      comment: true,
      createdAt: true,
      reviewerId: true,
      reviewer: userRef,
    },
    orderBy: { createdAt: 'asc' as const },
  },
} as const;

export type IntegrationApprovalRecord = Prisma.IntegrationApprovalGetPayload<{
  select: typeof approvalSelect;
}>;

export interface NewIntegrationApproval {
  id: string;
  workspaceId: string;
  projectId: string;
  integrationConnectionId: string;
  environmentId: string;
  mappingId: string | null;
  kind: 'SYNC_RUN' | 'AUTOMATION_POLICY';
  syncJobId?: string;
  ruleId?: string;
  subjectHash: string | null;
  target: string | null;
  summary: Record<string, unknown>;
  requiredApprovals: number;
  requestedById: string | null;
  expiresAt: Date;
}

/** The approval gate for sensitive runs and automation policies. */
export class IntegrationApprovalRepository {
  constructor(private readonly db: DbClient) {}

  async create(input: NewIntegrationApproval): Promise<void> {
    await this.db.integrationApproval.create({
      data: { ...input, summary: input.summary as Prisma.InputJsonValue },
    });
  }

  async get(scope: ProjectScope, id: string): Promise<IntegrationApprovalRecord | null> {
    return this.db.integrationApproval.findFirst({
      where: { id, workspaceId: scope.workspaceId, projectId: scope.projectId },
      select: approvalSelect,
    });
  }

  async forJob(jobId: string): Promise<IntegrationApprovalRecord | null> {
    return this.db.integrationApproval.findUnique({
      where: { syncJobId: jobId },
      select: approvalSelect,
    });
  }

  async list(
    scope: ProjectScope,
    status?: IntegrationApprovalStatus,
  ): Promise<IntegrationApprovalRecord[]> {
    return this.db.integrationApproval.findMany({
      where: {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        ...(status ? { status } : {}),
      },
      select: approvalSelect,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 100,
    });
  }

  async countPending(scope: ProjectScope, connectionId?: string): Promise<number> {
    return this.db.integrationApproval.count({
      where: {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        status: 'PENDING',
        ...(connectionId ? { integrationConnectionId: connectionId } : {}),
      },
    });
  }

  /** Serialises decisions on one approval. Call inside a transaction. */
  async lock(id: string): Promise<void> {
    await this.db
      .$queryRaw`SELECT 1 FROM "integration_approvals" WHERE "id" = ${id}::uuid FOR UPDATE`;
  }

  async addDecision(input: {
    workspaceId: string;
    approvalId: string;
    reviewerId: string;
    decision: ApprovalDecision;
    comment: string | null;
  }): Promise<void> {
    await this.db.integrationApprovalDecision.create({ data: input });
  }

  /** Conditional on PENDING, so a decision never overrides an earlier outcome. */
  async settle(id: string, status: IntegrationApprovalStatus, now: Date): Promise<boolean> {
    const result = await this.db.integrationApproval.updateMany({
      where: { id, status: 'PENDING' },
      data: { status, decidedAt: now },
    });
    return result.count === 1;
  }

  async expiredPending(now: Date, limit: number) {
    return this.db.integrationApproval.findMany({
      where: { status: 'PENDING', expiresAt: { lte: now } },
      select: { id: true, syncJobId: true, workspaceId: true, projectId: true },
      orderBy: { expiresAt: 'asc' },
      take: limit,
    });
  }
}
