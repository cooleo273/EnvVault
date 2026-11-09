import { randomBytes, randomUUID } from 'node:crypto';
import { SYNC_JOB_STATUSES, canTransition, type SyncJobStatus } from '@envvault/shared';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createRepositories } from '../../src/repositories/index.js';
import {
  createTenant,
  disconnectTestDb,
  expectTriggerRejection,
  expectViolation,
  type Tenant,
  testDb,
  truncateAll,
  userData,
} from './helpers.js';

const db = testDb();
const repos = createRepositories(db);
const bytes = (n: number) => new Uint8Array(randomBytes(n));

describe('sync engine storage', () => {
  let t: Tenant;
  let connectionId: string;
  let mappingId: string;

  beforeEach(async () => {
    await truncateAll(db);
    t = await createTenant(db, 'engine');
    const connection = await db.integrationConnection.create({
      data: {
        workspaceId: t.workspaceId,
        projectId: t.projectId,
        provider: 'VERCEL',
        name: 'Vercel',
        credentialCiphertext: bytes(40),
        credentialIv: bytes(12),
        credentialAuthTag: bytes(16),
        credentialEncryptedDataKey: bytes(61),
        credentialAlgorithm: 'AES_256_GCM',
        credentialEnvelopeVersion: 1,
        credentialKmsKeyVersion: 1,
        encryptionKeyId: t.encryptionKeyId,
      },
    });
    connectionId = connection.id;
    mappingId = await repos.integrations.createMapping(
      { workspaceId: t.workspaceId, projectId: t.projectId } as never,
      {
        connectionId,
        environmentId: t.developmentId,
        target: 'PREVIEW',
        gitBranch: null,
        customEnvironmentId: null,
        customEnvironmentSlug: null,
        createdById: t.userId,
      },
    );
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  const job = (overrides: Record<string, unknown> = {}) => ({
    workspaceId: t.workspaceId,
    projectId: t.projectId,
    integrationConnectionId: connectionId,
    environmentId: t.developmentId,
    mappingId,
    status: 'QUEUED' as const,
    trigger: 'MANUAL' as const,
    ...overrides,
  });

  it('enforces the same transitions as the shared table', async () => {
    const leased = (status: SyncJobStatus) =>
      status === 'RUNNING'
        ? { leaseOwner: 'worker', leaseExpiresAt: new Date(Date.now() + 60_000) }
        : { leaseOwner: null, leaseExpiresAt: null };
    for (const from of SYNC_JOB_STATUSES) {
      for (const to of SYNC_JOB_STATUSES) {
        if (from === to) continue;
        await db.integrationSyncJob.deleteMany();
        const row = await db.integrationSyncJob.create({
          data: job({ status: from, ...leased(from) }),
        });
        const update = db.integrationSyncJob.update({
          where: { id: row.id },
          data: { status: to, ...leased(to) },
        });
        if (canTransition(from, to)) await update;
        else await expectTriggerRejection(update, /a sync job cannot move from/);
      }
    }
  }, 120_000);

  it('requires a lease exactly while running', async () => {
    await expectViolation(
      db.integrationSyncJob.create({ data: job({ status: 'RUNNING' }) }),
      'check',
      'integration_sync_jobs_lease_chk',
    );
    await expectViolation(
      db.integrationSyncJob.create({ data: job({ leaseOwner: 'worker' }) }),
      'check',
      'integration_sync_jobs_lease_chk',
    );
  });

  it('allows one active job per mapping but any number of finished ones', async () => {
    await db.integrationSyncJob.create({ data: job({ status: 'SUCCEEDED' }) });
    await db.integrationSyncJob.create({ data: job({ status: 'DEAD_LETTERED' }) });
    await db.integrationSyncJob.create({ data: job({ status: 'AWAITING_APPROVAL' }) });
    await expectViolation(
      db.integrationSyncJob.create({ data: job() }),
      'unique',
      'integration_sync_jobs_active_key',
    );
  });

  it('refuses a repeated idempotency key within a workspace', async () => {
    await db.integrationSyncJob.create({
      data: job({ status: 'SUCCEEDED', idempotencyKey: 'rule:one:1' }),
    });
    await expectViolation(
      db.integrationSyncJob.create({
        data: job({ status: 'SUCCEEDED', idempotencyKey: 'rule:one:1' }),
      }),
      'unique',
    );
  });

  it('gives a job to exactly one of many concurrent claims', async () => {
    const id = randomUUID();
    await db.integrationSyncJob.create({ data: job({ id }) });
    const now = new Date();
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        repos.syncJobs.claim({ workerId: `worker-${String(i)}`, now, leaseSeconds: 60 }),
      ),
    );
    const claimed = results.flatMap((r) =>
      r.status === 'fulfilled' && r.value !== null ? [r.value] : [],
    );
    expect(claimed).toEqual([id]);
    const stored = await db.integrationSyncJob.findUniqueOrThrow({ where: { id } });
    expect(stored).toMatchObject({ status: 'RUNNING', attempt: 1 });
    expect(await db.integrationSyncAttempt.count({ where: { syncJobId: id } })).toBe(1);
  });

  it('does not claim a job before it is due or while it waits for approval', async () => {
    const now = new Date();
    await db.integrationSyncJob.create({
      data: job({ status: 'RETRY_SCHEDULED', scheduledAt: new Date(now.getTime() + 60_000) }),
    });
    expect(await repos.syncJobs.claim({ workerId: 'w', now, leaseSeconds: 60 })).toBeNull();
    await db.integrationSyncJob.deleteMany();
    await db.integrationSyncJob.create({ data: job({ status: 'AWAITING_APPROVAL' }) });
    expect(await repos.syncJobs.claim({ workerId: 'w', now, leaseSeconds: 60 })).toBeNull();
  });

  it('ignores a finish or heartbeat from a worker that lost the lease', async () => {
    const id = randomUUID();
    await db.integrationSyncJob.create({ data: job({ id }) });
    const now = new Date();
    await repos.syncJobs.claim({ workerId: 'current', now, leaseSeconds: 60 });
    expect(await repos.syncJobs.heartbeat(id, 'old', now, 60)).toBeNull();
    const finished = await repos.syncJobs.finish(id, 'old', 1, {
      status: 'SUCCEEDED',
      attemptStatus: 'SUCCEEDED',
      summary: {},
      counts: {},
      errorCode: null,
      errorMessage: null,
      now,
    });
    expect(finished).toBe(false);
    expect((await repos.syncJobs.byId(id))?.status).toBe('RUNNING');
  });

  it('keeps attempts unique per job and their identity fixed', async () => {
    const id = randomUUID();
    await db.integrationSyncJob.create({ data: job({ id }) });
    await repos.syncJobs.claim({ workerId: 'w', now: new Date(), leaseSeconds: 60 });
    await expectViolation(
      db.integrationSyncAttempt.create({
        data: { workspaceId: t.workspaceId, syncJobId: id, number: 1, workerId: 'w' },
      }),
      'unique',
    );
    await expectTriggerRejection(
      db.integrationSyncAttempt.updateMany({ data: { number: 2 } }),
      /immutable|cannot change|cannot be changed/,
    );
  });

  describe('approvals', () => {
    const approval = (overrides: Record<string, unknown> = {}) => ({
      workspaceId: t.workspaceId,
      projectId: t.projectId,
      integrationConnectionId: connectionId,
      environmentId: t.developmentId,
      kind: 'SYNC_RUN' as const,
      requestedById: t.userId,
      subjectHash: 'a'.repeat(64),
      expiresAt: new Date(Date.now() + 60_000),
      ...overrides,
    });

    async function open() {
      const id = randomUUID();
      await db.integrationSyncJob.create({
        data: job({ id, status: 'AWAITING_APPROVAL' }),
      });
      return db.integrationApproval.create({ data: approval({ syncJobId: id }) });
    }

    it('refuses a decision by the requester', async () => {
      const created = await open();
      await expectTriggerRejection(
        db.integrationApprovalDecision.create({
          data: {
            workspaceId: t.workspaceId,
            approvalId: created.id,
            reviewerId: t.userId,
            decision: 'APPROVED',
          },
        }),
        /cannot be decided by its requester/,
      );
    });

    it('binds an approval to its subject and refuses changing an outcome', async () => {
      const created = await open();
      await expectTriggerRejection(
        db.integrationApproval.update({
          where: { id: created.id },
          data: { subjectHash: 'b'.repeat(64) },
        }),
        /immutable|cannot change|cannot be changed/,
      );
      await db.integrationApproval.update({
        where: { id: created.id },
        data: { status: 'DENIED' },
      });
      await expectTriggerRejection(
        db.integrationApproval.update({
          where: { id: created.id },
          data: { status: 'APPROVED' },
        }),
        /cannot change/,
      );
    });

    it('requires a job for a run and a rule for a policy', async () => {
      await expectViolation(
        db.integrationApproval.create({ data: approval() }),
        'check',
        'integration_approvals_subject_chk',
      );
    });
  });

  describe('rules', () => {
    const rule = (overrides: Record<string, unknown> = {}) => ({
      workspaceId: t.workspaceId,
      projectId: t.projectId,
      integrationConnectionId: connectionId,
      mappingId,
      name: 'Rule',
      trigger: 'SCHEDULE' as const,
      intervalMinutes: 60,
      createdById: t.userId,
      updatedById: t.userId,
      ...overrides,
    });

    it('needs an interval for scheduled triggers and within limits', async () => {
      await expectViolation(
        db.integrationAutomationRule.create({ data: rule({ intervalMinutes: null }) }),
        'check',
        'integration_rules_interval_chk',
      );
      await expectViolation(
        db.integrationAutomationRule.create({ data: rule({ intervalMinutes: 1 }) }),
        'check',
        'integration_rules_interval_chk',
      );
      await expectViolation(
        db.integrationAutomationRule.create({
          data: rule({ trigger: 'MANUAL', intervalMinutes: 60 }),
        }),
        'check',
        'integration_rules_interval_chk',
      );
    });

    it('refuses a mapping of another connection', async () => {
      const other = await db.integrationConnection.create({
        data: {
          workspaceId: t.workspaceId,
          projectId: t.projectId,
          provider: 'VERCEL',
          name: 'Other',
        },
      });
      await expectViolation(
        db.integrationAutomationRule.create({
          data: rule({ integrationConnectionId: other.id }),
        }),
        'foreign_key',
      );
    });

    it('keeps a policy approver apart from the rule’s authors', async () => {
      const created = await db.integrationAutomationRule.create({ data: rule() });
      await expectViolation(
        db.integrationAutomationRule.update({
          where: { id: created.id },
          data: {
            policyHash: 'a'.repeat(64),
            policyExpiresAt: new Date(Date.now() + 60_000),
            policyApprovedById: t.userId,
          },
        }),
        'check',
        'integration_rules_policy_separation_chk',
      );
    });

    it('gives each due slot to one claim', async () => {
      const created = await db.integrationAutomationRule.create({
        data: rule({ enabled: true, nextEvaluationAt: new Date(1000) }),
      });
      const now = new Date();
      const claims = await Promise.all(
        Array.from({ length: 6 }, () => repos.automationRules.claimDue(now)),
      );
      expect(claims.filter(Boolean).map((c) => c?.id)).toEqual([created.id]);
      expect(await repos.automationRules.claimDue(now)).toBeNull();
    });

    it('clears a policy whenever a rule is edited', async () => {
      const reviewer = await db.user.create({ data: userData('reviewer@example.test') });
      const created = await db.integrationAutomationRule.create({
        data: rule({
          policyHash: 'a'.repeat(64),
          policyExpiresAt: new Date(Date.now() + 60_000),
          policyApprovedById: reviewer.id,
        }),
      });
      await repos.automationRules.update(
        { workspaceId: t.workspaceId, projectId: t.projectId } as never,
        created.id,
        { name: 'Renamed' },
        t.userId,
      );
      expect(
        await db.integrationAutomationRule.findUniqueOrThrow({ where: { id: created.id } }),
      ).toMatchObject({ policyHash: null, policyApprovedById: null, policyExpiresAt: null });
    });
  });

  describe('notifications', () => {
    it('absorbs a repeated key per recipient', async () => {
      const row = {
        recipientId: t.userId,
        workspaceId: t.workspaceId,
        type: 'integration.sync_failed',
        title: 'Failed',
        body: null,
        data: {},
        dedupeKey: 'key',
      };
      expect(await repos.notifications.createMany([row])).toBe(1);
      expect(await repos.notifications.createMany([row])).toBe(0);
      expect(await db.notification.count()).toBe(1);
    });
  });
});
