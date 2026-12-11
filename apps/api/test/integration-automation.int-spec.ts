import { generateKeyring, LocalKeyProvider } from '@envvault/crypto';
import { truncateAllTables } from '@envvault/database/testing';
import {
  automationRuleListSchema,
  automationRuleSchema,
  driftReportSchema,
  integrationApprovalListSchema,
  integrationApprovalSchema,
  integrationConnectionSchema,
  integrationHealthSchema,
  integrationMappingSchema,
  integrationSummarySchema,
  notificationListSchema,
  notificationPreferenceListSchema,
  paginatedSchema,
  syncAttemptListSchema,
  syncJobSchema,
  syncPlanSchema,
} from '@envvault/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AutomationService } from '../src/integrations/automation.service.js';
import { IntegrationApprovalsService } from '../src/integrations/integration-approvals.service.js';
import { IntegrationHealthService } from '../src/integrations/integration-health.service.js';
import { IntegrationWorkerService } from '../src/integrations/integration-worker.service.js';
import { SyncEngine } from '../src/integrations/sync-engine.service.js';
import { Harness, type TestUser } from './support/harness.js';
import { MockVercel } from './support/mock-vercel.js';
import { client } from './support/secrets-world.js';

// Synthetic values and tokens only.
const TOKEN = 'synthetic-vercel-token-0123456789abcdef';
const VALUE = 'synthetic-automation-value-5e1c';
const WORKER = 'test-worker';

let h: Harness;
let api: ReturnType<typeof client>;
let vercel: MockVercel;
let engine: SyncEngine;

beforeAll(async () => {
  vercel = await MockVercel.start();
  h = await Harness.start(
    {
      VERCEL_API_URL: vercel.url,
      STEP_UP_RATE_LIMIT: '100',
      INTEGRATION_SYNC_RATE_LIMIT: '100',
      INTEGRATION_HEALTH_CHECK_MINUTES: '60',
    },
    {
      encryption: {
        status: 'ready',
        provider: new LocalKeyProvider(generateKeyring(), { nodeEnv: 'test' }),
      },
    },
  );
  api = client(h);
  engine = h.app.get(SyncEngine);
});
afterAll(async () => {
  await h.stop();
  await vercel.stop();
});
beforeEach(async () => {
  await truncateAllTables(h.db);
  vercel.reset();
  vercel.tokens.set(TOKEN, { userId: 'user_synthetic', username: 'synthetic', teams: ['team_a'] });
  vercel.addProject('prj_web', 'web', 'team_a');
});

async function world(label = 'auto') {
  const w = await api.world(label);
  const lead = h.newUser(`${label}-lead`);
  const leadMembership = await api.addToProject(w, lead, 'project-admin');
  await api.grant(w, w.prod, leadMembership, 'environment-writer');
  await api.grant(w, w.prod, leadMembership, 'environment-exporter');
  const reviewer = h.newUser(`${label}-reviewer`);
  const reviewerMembership = await api.addToProject(w, reviewer, 'project-viewer');
  await api.grant(w, w.prod, reviewerMembership, 'environment-approver');
  const base = `/workspaces/${w.ws}/projects/${w.project}/integrations`;
  return { ...w, lead, reviewer, base, leadMembership, reviewerMembership };
}
type World = Awaited<ReturnType<typeof world>>;

const secret = (w: World, env: string, key: string, value = VALUE) =>
  api.createSecret(w.lead, w.secrets(env), { key, value, type: 'SECRET' });

async function linked(w: World, target = 'PREVIEW', env = w.dev) {
  await api.stepUp(w.lead);
  const connection = await api.ok(
    api.call(w.lead, 'post', `${w.base}/vercel`, {
      name: `Vercel ${target}`,
      token: TOKEN,
      teamId: 'team_a',
    }),
    201,
    integrationConnectionSchema,
  );
  await api.stepUp(w.lead);
  await api.ok(
    api.call(w.lead, 'put', `${w.base}/${connection.id}/vercel/project`, { projectId: 'prj_web' }),
    200,
  );
  await api.stepUp(w.lead);
  const mapping = await api.ok(
    api.call(w.lead, 'post', `${w.base}/${connection.id}/mappings`, {
      environmentId: env,
      target,
    }),
    201,
    integrationMappingSchema,
  );
  return { connection, mapping, path: `${w.base}/${connection.id}/mappings/${mapping.id}` };
}

async function enqueue(w: World, path: string, options: object = {}, user: TestUser = w.lead) {
  const plan = await api.ok(api.call(user, 'post', `${path}/preview`, {}), 200, syncPlanSchema);
  await api.stepUp(user);
  return api.ok(
    api.call(user, 'post', `${path}/jobs`, { planHash: plan.planHash, ...options }),
    202,
    syncJobSchema,
  );
}

async function drain(worker = WORKER) {
  for (;;) {
    const id = await engine.claim(worker);
    if (!id) return;
    await engine.run(id, worker);
  }
}

// The owner reads, because several tests remove the lead's access.
const job = (w: World, id: string) =>
  api.ok(api.call(w.owner, 'get', `${w.base}/jobs/${id}`), 200, syncJobSchema);
const attempts = (w: World, id: string) =>
  api.ok(api.call(w.owner, 'get', `${w.base}/jobs/${id}/attempts`), 200, syncAttemptListSchema);
const makeDue = (id: string) =>
  h.db.integrationSyncJob.update({ where: { id }, data: { scheduledAt: new Date(0) } });
const expireLease = (id: string) =>
  h.db.integrationSyncJob.update({ where: { id }, data: { leaseExpiresAt: new Date(1000) } });
const written = () =>
  vercel
    .variables('prj_web')
    .map((v) => v.key)
    .sort();

describe('durable jobs', () => {
  it('queues a job, runs it in a worker and records the attempt', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    const queued = await enqueue(w, path, { reason: 'release 12' });
    expect(queued).toMatchObject({ status: 'QUEUED', trigger: 'MANUAL', attempt: 0 });
    expect(written()).toEqual([]);
    await drain();
    const done = await job(w, queued.id);
    expect(done).toMatchObject({ status: 'SUCCEEDED', attempt: 1, reason: 'release 12' });
    expect(done.counts).toEqual({ written: 1 });
    const history = await attempts(w, queued.id);
    expect(history.items.map((a) => [a.number, a.status])).toEqual([[1, 'SUCCEEDED']]);
    const row = await h.db.integrationSyncJob.findUniqueOrThrow({ where: { id: queued.id } });
    expect(row.leaseOwner).toBeNull();
  });

  it('allows one active job per mapping', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    const first = await enqueue(w, path);
    const plan = await api.ok(api.call(w.lead, 'post', `${path}/preview`, {}), 200, syncPlanSchema);
    await api.stepUp(w.lead);
    expect(
      await api.fails(api.call(w.lead, 'post', `${path}/jobs`, { planHash: plan.planHash }), 409),
    ).toBe('SYNC_IN_PROGRESS');
    await drain();
    expect((await job(w, first.id)).status).toBe('SUCCEEDED');
  });

  it('runs one job per connection, so a provider token is never used in parallel', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { connection, path } = await linked(w);
    await api.stepUp(w.lead);
    const second = await api.ok(
      api.call(w.lead, 'post', `${w.base}/${connection.id}/mappings`, {
        environmentId: w.dev,
        target: 'DEVELOPMENT',
      }),
      201,
      integrationMappingSchema,
    );
    await enqueue(w, path);
    await enqueue(w, `${w.base}/${connection.id}/mappings/${second.id}`);
    const first = await engine.claim('a');
    expect(first).not.toBeNull();
    expect(await engine.claim('b')).toBeNull();
    await engine.run(first ?? '', 'a');
    expect(await engine.claim('b')).not.toBeNull();
  });

  it('retries a rate limited job without repeating what it finished', async () => {
    const w = await world();
    for (const key of ['A', 'B', 'C']) await secret(w, w.dev, key);
    const { path } = await linked(w);
    vercel.rateLimitAfterWrites = 1;
    const queued = await enqueue(w, path);
    await drain();
    const waiting = await job(w, queued.id);
    expect(waiting).toMatchObject({
      status: 'RETRY_SCHEDULED',
      errorCode: 'PROVIDER_RATE_LIMITED',
    });
    expect(new Date(waiting.scheduledAt).getTime()).toBeGreaterThan(Date.now() + 30_000);
    vercel.rateLimitAfterWrites = null;
    await drain();
    expect((await job(w, queued.id)).status).toBe('RETRY_SCHEDULED');
    const writes = vercel.writes;
    await makeDue(queued.id);
    await drain();
    const done = await job(w, queued.id);
    expect(done).toMatchObject({ status: 'SUCCEEDED', attempt: 2 });
    expect(done.counts).toEqual({ written: 3 });
    expect(vercel.writes - writes).toBe(2);
    expect(written()).toEqual(['A', 'B', 'C']);
  });

  it('dead letters a job that runs out of attempts', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    const queued = await enqueue(w, path);
    await h.db.integrationSyncJob.update({ where: { id: queued.id }, data: { maxAttempts: 2 } });
    vercel.down = true;
    await drain();
    expect((await job(w, queued.id)).status).toBe('RETRY_SCHEDULED');
    await makeDue(queued.id);
    await drain();
    expect(await job(w, queued.id)).toMatchObject({
      status: 'DEAD_LETTERED',
      errorCode: 'PROVIDER_UNAVAILABLE',
    });
    const inbox = await api.ok(
      api.call(w.lead, 'get', '/notifications'),
      200,
      notificationListSchema,
    );
    expect(inbox.items.map((n) => n.type)).toContain('integration.job_dead_lettered');
  });

  it('does not retry a permanent provider failure', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { connection, path } = await linked(w);
    const queued = await enqueue(w, path);
    vercel.tokens.clear();
    await drain();
    expect(await job(w, queued.id)).toMatchObject({
      status: 'FAILED',
      errorCode: 'PROVIDER_AUTH_FAILED',
      attempt: 1,
    });
    const stored = await api.ok(
      api.call(w.lead, 'get', `${w.base}/${connection.id}`),
      200,
      integrationConnectionSchema,
    );
    expect(stored).toMatchObject({ status: 'ERROR', health: 'AUTH_EXPIRED' });
  });

  it('reports partial success per variable', async () => {
    const w = await world();
    for (const key of ['GOOD', 'REJECTED']) await secret(w, w.dev, key);
    const { path } = await linked(w);
    vercel.rejectKeys.add('REJECTED');
    const queued = await enqueue(w, path);
    await drain();
    const done = await job(w, queued.id);
    expect(done.status).toBe('PARTIAL');
    expect(done.items.map((i) => [i.key, i.outcome])).toEqual([
      ['GOOD', 'written'],
      ['REJECTED', 'failed'],
    ]);
  });

  it('retries only what a finished job left undone, once', async () => {
    const w = await world();
    for (const key of ['GOOD', 'REJECTED']) await secret(w, w.dev, key);
    const { path } = await linked(w);
    vercel.rejectKeys.add('REJECTED');
    const queued = await enqueue(w, path);
    await drain();
    vercel.rejectKeys.clear();
    const writes = vercel.writes;
    await api.stepUp(w.lead);
    const retry = await api.ok(
      api.call(w.lead, 'post', `${w.base}/jobs/${queued.id}/retry`),
      202,
      syncJobSchema,
    );
    expect(retry.retryOfJobId).toBe(queued.id);
    await drain();
    expect((await job(w, retry.id)).status).toBe('SUCCEEDED');
    expect(vercel.writes - writes).toBe(1);
    await api.stepUp(w.lead);
    expect(
      await api.fails(api.call(w.lead, 'post', `${w.base}/jobs/${queued.id}/retry`), 409),
    ).toBe('JOB_NOT_RETRYABLE');
  });

  it('cannot retry a job that succeeded', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    const queued = await enqueue(w, path);
    await drain();
    await api.stepUp(w.lead);
    expect(
      await api.fails(api.call(w.lead, 'post', `${w.base}/jobs/${queued.id}/retry`), 409),
    ).toBe('JOB_NOT_RETRYABLE');
  });

  it('filters and paginates job history', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    await enqueue(w, path, { reason: 'first' });
    await drain();
    await secret(w, w.dev, 'B');
    await enqueue(w, path, { reason: 'second' });
    const list = (query: string) =>
      api.ok(
        api.call(w.lead, 'get', `${w.base}/jobs?${query}`),
        200,
        paginatedSchema(syncJobSchema),
      );
    expect((await list('pageSize=1')).total).toBe(2);
    expect((await list('status=QUEUED')).items.map((j) => j.reason)).toEqual(['second']);
    expect((await list('search=first')).items.map((j) => j.reason)).toEqual(['first']);
    expect((await list('provider=docker')).total).toBe(0);
    expect((await list(`environmentId=${w.prod}`)).total).toBe(0);
  });
});

describe('recovery', () => {
  it('recovers a job whose worker died before writing anything', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    const queued = await enqueue(w, path);
    expect(await engine.claim('dead-worker')).toBe(queued.id);
    expect(await engine.recoverExpired(new Date(), 10)).toBe(0);
    await expireLease(queued.id);
    expect(await engine.recoverExpired(new Date(), 10)).toBe(1);
    expect(await job(w, queued.id)).toMatchObject({
      status: 'RETRY_SCHEDULED',
      errorCode: 'WORKER_LOST',
    });
    await makeDue(queued.id);
    await drain();
    expect(await job(w, queued.id)).toMatchObject({ status: 'SUCCEEDED', attempt: 2 });
    const history = await attempts(w, queued.id);
    expect(history.items.map((a) => a.status)).toEqual(['SUCCEEDED', 'LOST']);
  });

  it('dead letters a job whose workers keep dying', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    const queued = await enqueue(w, path);
    await h.db.integrationSyncJob.update({ where: { id: queued.id }, data: { maxAttempts: 1 } });
    await engine.claim('dead-worker');
    await expireLease(queued.id);
    await engine.recoverExpired(new Date(), 10);
    expect((await job(w, queued.id)).status).toBe('DEAD_LETTERED');
  });

  it('reports a write left in doubt instead of overwriting it', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    const queued = await enqueue(w, path);
    await engine.claim('dead-worker');
    // The crash: the create reached Vercel, EnvVault never recorded it.
    await h.db.integrationSyncAttempt.update({
      where: { syncJobId_number: { syncJobId: queued.id, number: 1 } },
      data: { inFlightKey: 'A' },
    });
    vercel.addVariable('prj_web', { key: 'A', value: VALUE, target: ['preview'] });
    await expireLease(queued.id);
    await engine.recoverExpired(new Date(), 10);
    expect((await job(w, queued.id)).errorCode).toBe('OUTCOME_UNCERTAIN');
    await makeDue(queued.id);
    const writes = vercel.writes;
    await drain();
    const done = await job(w, queued.id);
    expect(done.status).toBe('FAILED');
    expect(done.items).toEqual([
      expect.objectContaining({ key: 'A', outcome: 'uncertain', errorCode: 'OUTCOME_UNCERTAIN' }),
    ]);
    expect(vercel.writes).toBe(writes);
    const history = await attempts(w, queued.id);
    expect(history.items.find((a) => a.status === 'LOST')?.uncertainKey).toBe('A');
    const drift = await api.ok(
      api.call(w.lead, 'post', `${path}/reconcile/preview`, {}),
      200,
      driftReportSchema,
    );
    expect(drift.items[0]).toMatchObject({ key: 'A', kind: 'UNMANAGED_CONFLICT' });
  });

  it('fences off a worker that lost its lease', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    const queued = await enqueue(w, path);
    await engine.claim('slow-worker');
    await expireLease(queued.id);
    await engine.recoverExpired(new Date(), 10);
    await makeDue(queued.id);
    await engine.claim('new-worker');
    await engine.run(queued.id, 'slow-worker');
    expect(written()).toEqual([]);
    await engine.run(queued.id, 'new-worker');
    expect(await job(w, queued.id)).toMatchObject({ status: 'SUCCEEDED', attempt: 2 });
  });

  it('survives the API being rebuilt with jobs in flight', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    const queued = await enqueue(w, path);
    const worker = h.app.get(IntegrationWorkerService);
    await worker.tick();
    await worker.settled();
    expect(await job(w, queued.id)).toMatchObject({ status: 'SUCCEEDED' });
  });
});

describe('shutdown', () => {
  it('hands an interrupted job to its next attempt instead of failing it', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    const queued = await enqueue(w, path);
    await engine.claim(WORKER);
    engine.shutdown();
    try {
      await engine.run(queued.id, WORKER);
    } finally {
      (engine as unknown as { stopping: boolean }).stopping = false;
    }
    expect(await job(w, queued.id)).toMatchObject({
      status: 'RETRY_SCHEDULED',
      errorCode: 'WORKER_LOST',
    });
    expect(written()).toEqual([]);
    await makeDue(queued.id);
    await drain();
    expect((await job(w, queued.id)).status).toBe('SUCCEEDED');
  });
});

describe('safe execution', () => {
  it('stops at the next check when a running job is cancelled', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    const queued = await enqueue(w, path);
    await engine.claim(WORKER);
    const asked = await api.ok(
      api.call(w.lead, 'post', `${w.base}/jobs/${queued.id}/cancel`),
      200,
      syncJobSchema,
    );
    expect(asked).toMatchObject({ status: 'RUNNING', cancelRequested: true });
    await engine.run(queued.id, WORKER);
    expect((await job(w, queued.id)).status).toBe('CANCELLED');
    expect(written()).toEqual([]);
  });

  it('cancels a queued job straight away and refuses a finished one', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    const queued = await enqueue(w, path);
    await api.ok(api.call(w.lead, 'post', `${w.base}/jobs/${queued.id}/cancel`), 200);
    expect(await engine.claim(WORKER)).toBeNull();
    expect((await job(w, queued.id)).status).toBe('CANCELLED');
    expect(
      await api.fails(api.call(w.lead, 'post', `${w.base}/jobs/${queued.id}/cancel`), 409),
    ).toBe('JOB_NOT_CANCELLABLE');
  });

  it('stops when access is removed between queueing and running', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    const queued = await enqueue(w, path);
    await h.db.projectMembership.deleteMany({
      where: { workspaceMembershipId: w.leadMembership },
    });
    await drain();
    expect(await job(w, queued.id)).toMatchObject({
      status: 'FAILED',
      errorCode: 'ACTOR_NOT_AUTHORIZED',
    });
    expect(written()).toEqual([]);
    const refusal = await h.db.auditEvent.findFirst({
      where: { action: 'integration.sync_refused', outcome: 'DENIED' },
    });
    expect(refusal?.actorType).toBe('SYSTEM');
  });

  it('stops mid run when access is removed, keeping what was written', async () => {
    const w = await world();
    for (let i = 0; i < 30; i += 1) await secret(w, w.dev, `KEY_${String(100 + i)}`);
    const { path } = await linked(w);
    const queued = await enqueue(w, path);
    vercel.afterWrite = async () => {
      if (vercel.writes === 3) {
        await h.db.projectMembership.deleteMany({
          where: { workspaceMembershipId: w.leadMembership },
        });
      }
    };
    await drain();
    const done = await job(w, queued.id);
    expect(done).toMatchObject({ status: 'PARTIAL', errorCode: 'ACTOR_NOT_AUTHORIZED' });
    // The batch under way finishes; the next one never decrypts.
    expect(done.counts).toMatchObject({ written: 25, not_attempted: 5 });
  });

  it('stops mid run when the integration is disabled', async () => {
    const w = await world();
    for (let i = 0; i < 30; i += 1) await secret(w, w.dev, `KEY_${String(100 + i)}`);
    const { connection, path } = await linked(w);
    const queued = await enqueue(w, path);
    vercel.afterWrite = async () => {
      if (vercel.writes === 2) {
        await h.db.integrationConnection.update({
          where: { id: connection.id },
          data: { status: 'DISABLED' },
        });
      }
    };
    await drain();
    expect(await job(w, queued.id)).toMatchObject({
      status: 'PARTIAL',
      errorCode: 'INTEGRATION_DISABLED',
    });
    expect(vercel.writes).toBe(25);
  });

  it('refuses a queued job after the integration is disabled or disconnected', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { connection, path } = await linked(w);
    const queued = await enqueue(w, path);
    await api.ok(api.call(w.lead, 'post', `${w.base}/${connection.id}/disable`), 200);
    await drain();
    expect(await job(w, queued.id)).toMatchObject({
      status: 'FAILED',
      errorCode: 'INTEGRATION_DISABLED',
    });
  });

  it('cancels active jobs when an integration is disconnected', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { connection, path } = await linked(w);
    const queued = await enqueue(w, path);
    await api.stepUp(w.lead);
    await api.ok(api.call(w.lead, 'delete', `${w.base}/${connection.id}`), 204);
    expect(await job(w, queued.id)).toMatchObject({
      status: 'CANCELLED',
      errorCode: 'INTEGRATION_DISABLED',
    });
  });

  it('does not push a version nobody confirmed', async () => {
    const w = await world();
    const created = await secret(w, w.dev, 'A', 'synthetic-confirmed');
    const { path } = await linked(w);
    const queued = await enqueue(w, path);
    await api.ok(
      api.call(w.lead, 'patch', `${w.secrets(w.dev)}/${created.id}`, {
        value: 'synthetic-newer',
        expectedRevision: 1,
      }),
      200,
    );
    await drain();
    expect(await job(w, queued.id)).toMatchObject({
      status: 'CANCELLED',
      errorCode: 'SYNC_PLAN_CHANGED',
    });
    expect(written()).toEqual([]);
  });

  it('keeps job records free of values and tokens', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    vercel.rejectKeys.add('A');
    const queued = await enqueue(w, path);
    await drain();
    const rows = JSON.stringify([
      await h.db.integrationSyncJob.findMany(),
      await h.db.integrationSyncAttempt.findMany(),
      await h.db.notification.findMany(),
      await h.db.auditEvent.findMany({ where: { action: { startsWith: 'integration.' } } }),
    ]);
    expect(rows).not.toContain(VALUE);
    expect(rows).not.toContain(TOKEN);
    expect(queued.errorMessage).toBeNull();
  });
});

describe('isolation', () => {
  it('hides jobs, rules and approvals of another project or workspace', async () => {
    const w = await world('iso-a');
    await secret(w, w.dev, 'A');
    const { path, connection, mapping } = await linked(w);
    const queued = await enqueue(w, path);
    const other = await world('iso-b');
    const foreign = other.base;
    expect(await api.fails(api.call(other.lead, 'get', `${foreign}/jobs/${queued.id}`), 404)).toBe(
      'NOT_FOUND',
    );
    await api.stepUp(other.lead);
    expect(
      await api.fails(api.call(other.lead, 'post', `${foreign}/jobs/${queued.id}/retry`), 404),
    ).toBe('NOT_FOUND');
    await api.stepUp(other.lead);
    expect(
      await api.fails(
        api.call(other.lead, 'post', `${foreign}/automation-rules`, {
          name: 'Cross',
          integrationId: connection.id,
          mappingId: mapping.id,
          trigger: 'MANUAL',
        }),
        404,
      ),
    ).toBe('NOT_FOUND');
    const list = await api.ok(
      api.call(other.lead, 'get', `${foreign}/jobs`),
      200,
      paginatedSchema(syncJobSchema),
    );
    expect(list.total).toBe(0);
  });

  it('needs integration:read to look and integration:manage to act', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    const queued = await enqueue(w, path);
    const stranger = h.newUser('stranger');
    expect(await api.fails(api.call(stranger, 'get', `${w.base}/jobs`), 404)).toBe('NOT_FOUND');
    const viewer = h.newUser('viewer');
    await api.addToProject(w, viewer, 'project-viewer');
    expect(
      await api.fails(api.call(viewer, 'post', `${w.base}/jobs/${queued.id}/cancel`), 403),
    ).toBe('FORBIDDEN');
  });
});

describe('automation rules', () => {
  const rule = (w: World, body: object) =>
    api
      .stepUp(w.lead)
      .then(() =>
        api.ok(
          api.call(w.lead, 'post', `${w.base}/automation-rules`, body),
          201,
          automationRuleSchema,
        ),
      );
  // Each call is a new slot, because a slot is what makes a run unique.
  let slot = 1000;
  const due = (id: string) =>
    h.db.integrationAutomationRule.update({
      where: { id },
      data: { nextEvaluationAt: new Date((slot += 1000)) },
    });
  const automation = () => h.app.get(AutomationService);

  it('stays off until someone turns it on', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { connection, mapping } = await linked(w);
    const created = await rule(w, {
      name: 'Hourly',
      integrationId: connection.id,
      mappingId: mapping.id,
      trigger: 'SCHEDULE',
      intervalMinutes: 60,
    });
    expect(created).toMatchObject({ enabled: false, nextEvaluationAt: null });
    await due(created.id);
    await automation().evaluateDue(new Date(), 10);
    expect(await h.db.integrationSyncJob.count()).toBe(0);
  });

  it('queues one job per slot however many schedulers run', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { connection, mapping } = await linked(w);
    const created = await rule(w, {
      name: 'Hourly',
      integrationId: connection.id,
      mappingId: mapping.id,
      trigger: 'SCHEDULE',
      intervalMinutes: 60,
      enabled: true,
    });
    expect(created.nextEvaluationAt).not.toBeNull();
    await due(created.id);
    const now = new Date();
    await Promise.all([
      automation().evaluateDue(now, 5),
      automation().evaluateDue(now, 5),
      automation().evaluateDue(now, 5),
    ]);
    const jobs = await h.db.integrationSyncJob.findMany();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ trigger: 'SCHEDULED', ruleId: created.id, status: 'QUEUED' });
    const stored = await h.db.integrationAutomationRule.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(stored.nextEvaluationAt?.getTime()).toBeGreaterThan(now.getTime());
    await drain();
    expect(written()).toEqual(['A']);
  });

  it('skips a slot while the mapping is busy, without an error', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { connection, mapping, path } = await linked(w);
    const created = await rule(w, {
      name: 'Hourly',
      integrationId: connection.id,
      mappingId: mapping.id,
      trigger: 'SCHEDULE',
      intervalMinutes: 60,
      enabled: true,
    });
    await enqueue(w, path);
    await due(created.id);
    expect(await automation().evaluateDue(new Date(), 5)).toBe(1);
    expect(await h.db.integrationSyncJob.count()).toBe(1);
  });

  it('runs a secret update rule only when new versions wait, and once per set', async () => {
    const w = await world();
    const { connection, mapping } = await linked(w);
    const created = await rule(w, {
      name: 'On change',
      integrationId: connection.id,
      mappingId: mapping.id,
      trigger: 'SECRET_UPDATE',
      enabled: true,
    });
    await due(created.id);
    await automation().evaluateDue(new Date(), 5);
    expect(await h.db.integrationSyncJob.count()).toBe(0);
    await secret(w, w.dev, 'A');
    await due(created.id);
    await automation().evaluateDue(new Date(), 5);
    expect(await h.db.integrationSyncJob.count()).toBe(1);
    await drain();
    expect(written()).toEqual(['A']);
    await due(created.id);
    await automation().evaluateDue(new Date(), 5);
    expect(await h.db.integrationSyncJob.count()).toBe(1);
  });

  it('never overwrites a conflict on its own', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    vercel.addVariable('prj_web', { key: 'A', target: ['preview'], value: 'synthetic-theirs' });
    const { connection, mapping } = await linked(w);
    const created = await rule(w, {
      name: 'Hourly',
      integrationId: connection.id,
      mappingId: mapping.id,
      trigger: 'SCHEDULE',
      intervalMinutes: 60,
      enabled: true,
    });
    await due(created.id);
    await automation().evaluateDue(new Date(), 5);
    await drain();
    expect(vercel.variables('prj_web')[0]?.value).toBe('synthetic-theirs');
  });

  it('acts with the creator’s access at run time and pauses after repeated failures', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { connection, mapping } = await linked(w);
    const created = await rule(w, {
      name: 'Hourly',
      integrationId: connection.id,
      mappingId: mapping.id,
      trigger: 'SCHEDULE',
      intervalMinutes: 60,
      enabled: true,
    });
    await h.db.projectMembership.deleteMany({
      where: { workspaceMembershipId: w.leadMembership },
    });
    for (let i = 0; i < 3; i += 1) {
      await due(created.id);
      await automation().evaluateDue(new Date(Date.now() + i * 1000), 5);
      await drain();
    }
    expect(written()).toEqual([]);
    const stored = await h.db.integrationAutomationRule.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(stored.consecutiveFailures).toBe(3);
    expect(stored.pausedReason).toBe('ACTOR_NOT_AUTHORIZED');
    await due(created.id);
    expect(await automation().evaluateDue(new Date(), 5)).toBe(0);
  });

  it('refuses a rule its author could not run by hand', async () => {
    const w = await world();
    const { connection, mapping } = await linked(w, 'PRODUCTION', w.prod);
    await api.stepUp(w.owner);
    expect(
      await api.fails(
        api.call(w.owner, 'post', `${w.base}/automation-rules`, {
          name: 'Sneaky',
          integrationId: connection.id,
          mappingId: mapping.id,
          trigger: 'SCHEDULE',
          intervalMinutes: 60,
        }),
        403,
      ),
    ).toBe('FORBIDDEN');
  });

  it('validates triggers, intervals and duplicate names', async () => {
    const w = await world();
    const { connection, mapping } = await linked(w);
    const base = { integrationId: connection.id, mappingId: mapping.id };
    await api.stepUp(w.lead);
    await api.fails(
      api.call(w.lead, 'post', `${w.base}/automation-rules`, {
        ...base,
        name: 'Fast',
        trigger: 'SCHEDULE',
        intervalMinutes: 1,
      }),
      400,
    );
    await rule(w, { ...base, name: 'Once', trigger: 'MANUAL' });
    await api.stepUp(w.lead);
    expect(
      await api.fails(
        api.call(w.lead, 'post', `${w.base}/automation-rules`, {
          ...base,
          name: 'Once',
          trigger: 'MANUAL',
        }),
        409,
      ),
    ).toBe('RULE_NAME_TAKEN');
    const list = await api.ok(
      api.call(w.lead, 'get', `${w.base}/automation-rules`),
      200,
      automationRuleListSchema,
    );
    expect(list.items.map((r) => r.name)).toEqual(['Once']);
  });

  describe('protected targets', () => {
    async function protectedRule(w: World) {
      await secret(w, w.prod, 'API_KEY');
      const { connection, mapping } = await linked(w, 'PRODUCTION', w.prod);
      const created = await rule(w, {
        name: 'Prod hourly',
        integrationId: connection.id,
        mappingId: mapping.id,
        trigger: 'SCHEDULE',
        intervalMinutes: 60,
        enabled: true,
      });
      expect(created.policy).toMatchObject({ required: true, active: false });
      await due(created.id);
      await automation().evaluateDue(new Date(), 5);
      await drain();
      return { connection, mapping, created };
    }
    const pending = async (w: World, user: TestUser) =>
      (
        await api.ok(
          api.call(user, 'get', `${w.base}/approvals?status=PENDING`),
          200,
          integrationApprovalListSchema,
        )
      ).items;
    const decide = async (w: World, user: TestUser, id: string, verb = 'approve') => {
      await api.stepUp(user);
      return api.call(user, 'post', `${w.base}/approvals/${id}/${verb}`, {});
    };

    it('waits for a reviewer and writes nothing until then', async () => {
      const w = await world();
      await protectedRule(w);
      const [approval] = await pending(w, w.reviewer);
      expect(approval).toMatchObject({ kind: 'SYNC_RUN', canDecide: true, target: 'Production' });
      expect(approval?.summary.keys).toEqual(['API_KEY']);
      expect(JSON.stringify(approval)).not.toContain(VALUE);
      expect(written()).toEqual([]);
      expect((await h.db.integrationSyncJob.findFirstOrThrow()).status).toBe('AWAITING_APPROVAL');
      await api.ok(decide(w, w.reviewer, approval?.id ?? ''), 200, integrationApprovalSchema);
      await drain();
      expect(written()).toEqual(['API_KEY']);
      expect((await h.db.integrationSyncJob.findFirstOrThrow()).status).toBe('SUCCEEDED');
    });

    it('refuses the requester, in the API and in the database', async () => {
      const w = await world();
      await protectedRule(w);
      const [approval] = await pending(w, w.lead);
      expect(approval?.canDecide).toBe(false);
      expect(await api.fails(decide(w, w.lead, approval?.id ?? ''), 403)).toBe(
        'APPROVAL_SELF_DECISION',
      );
      const lead = await h.db.user.findFirstOrThrow({ where: { email: w.lead.email } });
      await expect(
        h.db.integrationApprovalDecision.create({
          data: {
            workspaceId: w.ws,
            approvalId: approval?.id ?? '',
            reviewerId: lead.id,
            decision: 'APPROVED',
          },
        }),
      ).rejects.toThrow();
    });

    it('needs the review permission on that environment', async () => {
      const w = await world();
      await protectedRule(w);
      const [approval] = await pending(w, w.lead);
      const outsider = h.newUser('no-grant');
      await api.addToProject(w, outsider, 'project-viewer');
      expect(await api.fails(decide(w, outsider, approval?.id ?? ''), 403)).toBe('FORBIDDEN');
    });

    it('cancels the run on denial', async () => {
      const w = await world();
      await protectedRule(w);
      const [approval] = await pending(w, w.reviewer);
      await api.ok(decide(w, w.reviewer, approval?.id ?? '', 'deny'), 200);
      await drain();
      expect(await h.db.integrationSyncJob.findFirstOrThrow()).toMatchObject({
        status: 'CANCELLED',
        errorCode: 'APPROVAL_DENIED',
      });
      expect(written()).toEqual([]);
    });

    it('cannot be reused for a different secret version', async () => {
      const w = await world();
      await protectedRule(w);
      const [approval] = await pending(w, w.reviewer);
      await secret(w, w.prod, 'ADDED_LATER');
      await api.ok(decide(w, w.reviewer, approval?.id ?? ''), 200);
      await drain();
      expect(await h.db.integrationSyncJob.findFirstOrThrow()).toMatchObject({
        status: 'CANCELLED',
        errorCode: 'SYNC_PLAN_CHANGED',
      });
      expect(written()).toEqual([]);
    });

    it('expires an approval nobody decided, and cancels the run', async () => {
      const w = await world();
      await protectedRule(w);
      const later = new Date(Date.now() + 25 * 3_600_000);
      expect(await h.app.get(IntegrationApprovalsService).expire(later, 10)).toBe(1);
      expect(await h.db.integrationSyncJob.findFirstOrThrow()).toMatchObject({
        status: 'CANCELLED',
        errorCode: 'APPROVAL_EXPIRED',
      });
    });

    it('refuses a decision once the approval has expired', async () => {
      const w = await world();
      await protectedRule(w);
      const [approval] = await pending(w, w.reviewer);
      await h.db.$executeRawUnsafe(
        `ALTER TABLE "integration_approvals" DISABLE TRIGGER "integration_approvals_immutable"`,
      );
      await h.db.integrationApproval.updateMany({ data: { expiresAt: new Date(1000) } });
      await h.db.$executeRawUnsafe(
        `ALTER TABLE "integration_approvals" ENABLE TRIGGER "integration_approvals_immutable"`,
      );
      expect(await api.fails(decide(w, w.reviewer, approval?.id ?? ''), 409)).toBe(
        'APPROVAL_EXPIRED',
      );
    });

    it('rechecks the reviewer’s access at execution', async () => {
      const w = await world();
      await protectedRule(w);
      const [approval] = await pending(w, w.reviewer);
      await api.ok(decide(w, w.reviewer, approval?.id ?? ''), 200);
      const reviewer = await h.db.user.findFirstOrThrow({ where: { email: w.reviewer.email } });
      const member = await h.db.workspaceMembership.findFirstOrThrow({
        where: { workspaceId: w.ws, userId: reviewer.id },
      });
      await h.db.accessPolicy.deleteMany({ where: { workspaceMembershipId: member.id } });
      await drain();
      expect(await h.db.integrationSyncJob.findFirstOrThrow()).toMatchObject({
        status: 'CANCELLED',
        errorCode: 'APPROVAL_REQUIRED',
      });
      expect(written()).toEqual([]);
    });

    it('lets an approved policy stand in, and only for the exact rule', async () => {
      const w = await world();
      const { created } = await protectedRule(w);
      const [run] = await pending(w, w.reviewer);
      await api.ok(decide(w, w.reviewer, run?.id ?? '', 'deny'), 200);

      await api.stepUp(w.lead);
      const request = await api.ok(
        api.call(w.lead, 'post', `${w.base}/automation-rules/${created.id}/policy-request`),
        201,
        integrationApprovalSchema,
      );
      expect(request.kind).toBe('AUTOMATION_POLICY');
      expect(await api.fails(decide(w, w.lead, request.id), 403)).toBe('APPROVAL_SELF_DECISION');
      await api.ok(decide(w, w.reviewer, request.id), 200);
      const covered = await api.ok(
        api.call(w.lead, 'get', `${w.base}/automation-rules/${created.id}`),
        200,
        automationRuleSchema,
      );
      expect(covered.policy.active).toBe(true);

      await due(created.id);
      await automation().evaluateDue(new Date(), 5);
      await drain();
      expect(written()).toEqual(['API_KEY']);

      // Editing the rule is how a privileged user would try to widen an approved policy.
      await api.stepUp(w.lead);
      const edited = await api.ok(
        api.call(w.lead, 'patch', `${w.base}/automation-rules/${created.id}`, {
          intervalMinutes: 15,
        }),
        200,
        automationRuleSchema,
      );
      expect(edited.policy.active).toBe(false);
      await secret(w, w.prod, 'SECOND');
      await due(created.id);
      await automation().evaluateDue(new Date(), 5);
      await drain();
      expect(written()).toEqual(['API_KEY']);
      expect((await pending(w, w.reviewer)).map((a) => a.kind)).toEqual(['SYNC_RUN']);
    });

    it('requires a fresh review when a person retries a job covered by an automation policy', async () => {
      const w = await world();
      const { created } = await protectedRule(w);
      const [run] = await pending(w, w.reviewer);
      await api.ok(decide(w, w.reviewer, run?.id ?? '', 'deny'), 200);
      await api.stepUp(w.lead);
      const policy = await api.ok(
        api.call(w.lead, 'post', `${w.base}/automation-rules/${created.id}/policy-request`),
        201,
        integrationApprovalSchema,
      );
      await api.ok(decide(w, w.reviewer, policy.id), 200);
      vercel.rejectKeys.add('API_KEY');
      await due(created.id);
      await automation().evaluateDue(new Date(), 5);
      await drain();
      const failed = await h.db.integrationSyncJob.findFirstOrThrow({
        where: { ruleId: created.id, status: 'FAILED' },
      });
      vercel.rejectKeys.clear();
      await api.stepUp(w.lead);
      const retry = await api.ok(
        api.call(w.lead, 'post', `${w.base}/jobs/${failed.id}/retry`),
        202,
        syncJobSchema,
      );
      await drain();
      expect((await job(w, retry.id)).status).toBe('AWAITING_APPROVAL');
      expect(written()).toEqual([]);
      const [review] = await pending(w, w.reviewer);
      await api.ok(decide(w, w.reviewer, review?.id ?? ''), 200);
      await drain();
      expect((await job(w, retry.id)).status).toBe('SUCCEEDED');
    });

    it('stops honouring a policy once it expires', async () => {
      const w = await world();
      const { created } = await protectedRule(w);
      const [run] = await pending(w, w.reviewer);
      await api.ok(decide(w, w.reviewer, run?.id ?? '', 'deny'), 200);
      await api.stepUp(w.lead);
      const request = await api.ok(
        api.call(w.lead, 'post', `${w.base}/automation-rules/${created.id}/policy-request`),
        201,
        integrationApprovalSchema,
      );
      await api.ok(decide(w, w.reviewer, request.id), 200);
      await h.db.integrationAutomationRule.update({
        where: { id: created.id },
        data: { policyExpiresAt: new Date(1000) },
      });
      await due(created.id);
      await automation().evaluateDue(new Date(), 5);
      await drain();
      expect(written()).toEqual([]);
      expect((await pending(w, w.reviewer)).map((a) => a.kind)).toEqual(['SYNC_RUN']);
    });

    it.each([
      { protectedSource: true, target: 'PRODUCTION' },
      { protectedSource: true, target: 'PREVIEW' },
      { protectedSource: false, target: 'PRODUCTION' },
    ])('requires independent review for manual sync: %j', async ({ protectedSource, target }) => {
      const w = await world();
      const environmentId = protectedSource ? w.prod : w.dev;
      await secret(w, environmentId, 'API_KEY');
      await h.db.environment.update({
        where: { id: environmentId },
        data: { requiredApprovals: 0 },
      });
      if (!protectedSource) {
        await api.grant(w, environmentId, w.reviewerMembership, 'environment-approver');
      }
      const { path } = await linked(w, target, environmentId);
      const queued = await enqueue(w, path, { confirmProtected: true, confirmProduction: true });
      expect(queued.status).toBe('AWAITING_APPROVAL');
      const [approval] = await pending(w, w.reviewer);
      expect(approval?.requiredApprovals).toBe(1);
      await drain();
      expect(written()).toEqual([]);
      await api.fails(decide(w, w.lead, approval?.id ?? ''), 403);
      expect(written()).toEqual([]);
      await api.ok(decide(w, w.reviewer, approval?.id ?? ''), 200, integrationApprovalSchema);
      await drain();
      expect((await job(w, queued.id)).status).toBe('SUCCEEDED');
      expect(written()).toEqual(['API_KEY']);
    });

    it('holds a manual run when the environment requires reviewers', async () => {
      const w = await world();
      await secret(w, w.prod, 'API_KEY');
      await h.db.environment.update({ where: { id: w.prod }, data: { requiredApprovals: 2 } });
      const { path } = await linked(w, 'PRODUCTION', w.prod);
      const queued = await enqueue(w, path, { confirmProtected: true, confirmProduction: true });
      expect(queued.status).toBe('AWAITING_APPROVAL');
      const [approval] = await pending(w, w.reviewer);
      expect(approval?.requiredApprovals).toBe(2);
      await api.ok(decide(w, w.reviewer, approval?.id ?? ''), 200);
      await drain();
      expect(written()).toEqual([]);
      expect((await job(w, queued.id)).status).toBe('AWAITING_APPROVAL');
    });

    it('applies protection added while a job was queued', async () => {
      const w = await world();
      await secret(w, w.dev, 'A');
      const { connection, mapping } = await linked(w);
      const created = await rule(w, {
        name: 'Dev hourly',
        integrationId: connection.id,
        mappingId: mapping.id,
        trigger: 'SCHEDULE',
        intervalMinutes: 60,
        enabled: true,
      });
      await due(created.id);
      await automation().evaluateDue(new Date(), 5);
      await h.db.environment.update({ where: { id: w.dev }, data: { isProtected: true } });
      await h.db.accessPolicy.create({
        data: {
          workspaceId: w.ws,
          projectId: w.project,
          environmentId: w.dev,
          workspaceMembershipId: w.leadMembership,
          roleId: (await h.db.role.findFirstOrThrow({ where: { key: 'environment-exporter' } })).id,
          effect: 'ALLOW',
        },
      });
      await h.db.accessPolicy.create({
        data: {
          workspaceId: w.ws,
          projectId: w.project,
          environmentId: w.dev,
          workspaceMembershipId: w.leadMembership,
          roleId: (await h.db.role.findFirstOrThrow({ where: { key: 'environment-writer' } })).id,
          effect: 'ALLOW',
        },
      });
      await drain();
      expect(written()).toEqual([]);
      expect((await h.db.integrationSyncJob.findFirstOrThrow()).status).toBe('AWAITING_APPROVAL');
    });

    it('holds a retry for a fresh approval of the plan as it now stands', async () => {
      const w = await world();
      await secret(w, w.prod, 'FIRST');
      await secret(w, w.prod, 'SECOND');
      await h.db.environment.update({ where: { id: w.prod }, data: { requiredApprovals: 1 } });
      const { path } = await linked(w, 'PRODUCTION', w.prod);
      vercel.rejectKeys.add('SECOND');
      const queued = await enqueue(w, path, { confirmProtected: true, confirmProduction: true });
      const [first] = await pending(w, w.reviewer);
      await api.ok(decide(w, w.reviewer, first?.id ?? ''), 200);
      await drain();
      expect((await job(w, queued.id)).status).toBe('PARTIAL');
      vercel.rejectKeys.clear();

      await api.stepUp(w.lead);
      const retry = await api.ok(
        api.call(w.lead, 'post', `${w.base}/jobs/${queued.id}/retry`),
        202,
        syncJobSchema,
      );
      await drain();
      expect((await job(w, retry.id)).status).toBe('AWAITING_APPROVAL');
      expect(written()).toEqual(['FIRST']);
      const [second] = await pending(w, w.reviewer);
      expect(second?.jobId).toBe(retry.id);
      expect(second?.planHash).toMatch(/^[0-9a-f]{64}$/);

      // The approval names this plan; a new variable makes it a different one.
      // A reviewed environment refuses direct writes, so review is off while it is added.
      await h.db.environment.update({ where: { id: w.prod }, data: { requiredApprovals: 0 } });
      await secret(w, w.prod, 'THIRD');
      await h.db.environment.update({ where: { id: w.prod }, data: { requiredApprovals: 1 } });
      await api.ok(decide(w, w.reviewer, second?.id ?? ''), 200);
      await drain();
      expect((await job(w, retry.id)).status).toBe('CANCELLED');
      expect(written()).toEqual(['FIRST']);
    });

    it('withdraws an approval and its run', async () => {
      const w = await world();
      await protectedRule(w);
      const [approval] = await pending(w, w.lead);
      await api.ok(
        api.call(w.lead, 'post', `${w.base}/approvals/${approval?.id ?? ''}/cancel`),
        200,
      );
      expect((await h.db.integrationSyncJob.findFirstOrThrow()).status).toBe('CANCELLED');
    });
  });
});

describe('connection health', () => {
  const health = (w: World, id: string) =>
    api.ok(api.call(w.lead, 'get', `${w.base}/${id}/health`), 200, integrationHealthSchema);
  const monitor = () => h.app.get(IntegrationHealthService);

  it('starts unknown: a stored token proves nothing', async () => {
    const w = await world();
    const { connection } = await linked(w);
    expect((await health(w, connection.id)).status).toBe('UNKNOWN');
  });

  it('reads no variables and changes nothing at the provider', async () => {
    const w = await world();
    const { connection } = await linked(w);
    vercel.requests.length = 0;
    await api.ok(api.call(w.lead, 'post', `${w.base}/${connection.id}/check`), 200);
    expect(vercel.requests.every((r) => r.startsWith('GET '))).toBe(true);
    expect(vercel.requests.some((r) => r.includes('/env'))).toBe(false);
    const report = await health(w, connection.id);
    expect(report.status).toBe('ACTIVE');
    expect(report.history[0]).toMatchObject({ status: 'ACTIVE', trigger: 'manual' });
    expect(report.nextCheckAt).not.toBeNull();
  });

  it('tells expired tokens, missing access and provider outages apart', async () => {
    const w = await world();
    const { connection } = await linked(w);
    vercel.down = true;
    await api.fails(api.call(w.lead, 'post', `${w.base}/${connection.id}/check`), 503);
    expect((await health(w, connection.id)).status).toBe('PROVIDER_UNAVAILABLE');
    vercel.down = false;
    vercel.tokens.set(TOKEN, { userId: 'user_synthetic', username: 'synthetic', teams: [] });
    await api.fails(api.call(w.lead, 'post', `${w.base}/${connection.id}/check`), 502);
    expect((await health(w, connection.id)).status).toBe('PERMISSION_DENIED');
    vercel.tokens.clear();
    await api.fails(api.call(w.lead, 'post', `${w.base}/${connection.id}/check`), 502);
    const report = await health(w, connection.id);
    expect(report.status).toBe('AUTH_EXPIRED');
    expect(report.consecutiveFailures).toBe(3);
  });

  it('backs off after failures and recovers', async () => {
    const w = await world();
    const { connection } = await linked(w);
    vercel.tokens.clear();
    const scope = h.db.integrationConnection;
    const row = async () => scope.findUniqueOrThrow({ where: { id: connection.id } });
    await scope.update({
      where: { id: connection.id },
      data: { nextHealthCheckAt: new Date(1000) },
    });
    expect(await monitor().checkDue(new Date(), 5)).toBe(1);
    const failed = await row();
    expect(failed.healthFailures).toBe(1);
    const wait = (failed.nextHealthCheckAt?.getTime() ?? 0) - Date.now();
    expect(wait).toBeGreaterThan(100 * 60_000);
    vercel.tokens.set(TOKEN, {
      userId: 'user_synthetic',
      username: 'synthetic',
      teams: ['team_a'],
    });
    await scope.update({
      where: { id: connection.id },
      data: { nextHealthCheckAt: new Date(1000) },
    });
    await monitor().checkDue(new Date(), 5);
    expect(await row()).toMatchObject({ healthFailures: 0, status: 'ACTIVE' });
  });

  it('leaves disabled connections alone', async () => {
    const w = await world();
    const { connection } = await linked(w);
    await api.ok(api.call(w.lead, 'post', `${w.base}/${connection.id}/disable`), 200);
    vercel.requests.length = 0;
    expect(await monitor().checkDue(new Date(), 5)).toBe(0);
    expect(vercel.requests).toEqual([]);
    expect((await health(w, connection.id)).status).toBe('DISABLED');
  });

  it('notifies once about a lost token', async () => {
    const w = await world();
    const { connection } = await linked(w);
    vercel.tokens.clear();
    for (let i = 0; i < 3; i += 1) {
      await api.fails(api.call(w.lead, 'post', `${w.base}/${connection.id}/check`), 502);
    }
    const inbox = await api.ok(
      api.call(w.lead, 'get', '/notifications'),
      200,
      notificationListSchema,
    );
    expect(inbox.items.filter((n) => n.type === 'integration.connection_auth_failed')).toHaveLength(
      1,
    );
  });
});

describe('drift', () => {
  const report = (path: string, user: TestUser) =>
    api.ok(api.call(user, 'post', `${path}/reconcile/preview`, {}), 200, driftReportSchema);

  it('never claims equality it cannot verify', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    await enqueue(w, path);
    await drain();
    const drift = await report(path, w.lead);
    expect(drift.status).toBe('NO_DRIFT_DETECTED');
    expect(drift.items).toEqual([
      {
        key: 'A',
        kind: 'NO_DRIFT_DETECTED',
        verification: 'VALUE_NOT_VERIFIABLE',
        plannedAction: 'unchanged',
      },
    ]);
    expect(drift.limitations.join(' ')).toContain('never returns values');
  });

  it('finds missing, changed, stale and orphaned variables, without changing anything', async () => {
    const w = await world();
    const a = await secret(w, w.dev, 'CHANGED');
    await secret(w, w.dev, 'DELETED_REMOTELY');
    const stale = await secret(w, w.dev, 'STALE');
    const orphan = await secret(w, w.dev, 'ORPHANED');
    const { path } = await linked(w);
    await enqueue(w, path);
    await drain();
    vercel.edit('prj_web', 'CHANGED', 'synthetic-edited');
    const project = vercel.projects.get('prj_web');
    if (project) project.env = project.env.filter((v) => v.key !== 'DELETED_REMOTELY');
    await api.ok(
      api.call(w.lead, 'patch', `${w.secrets(w.dev)}/${stale.id}`, {
        value: 'synthetic-newer',
        expectedRevision: 1,
      }),
      200,
    );
    await api.ok(api.call(w.lead, 'delete', `${w.secrets(w.dev)}/${orphan.id}`), 204);
    vercel.addVariable('prj_web', { key: 'UNRELATED', target: ['preview'] });
    vercel.requests.length = 0;
    const drift = await report(path, w.lead);
    expect(a.id).toBeTruthy();
    expect(drift.status).toBe('DRIFTED');
    expect(drift.counts).toEqual({
      CHANGED_EXTERNALLY: 1,
      MISSING_MANAGED: 1,
      STALE_VERSION: 1,
      ORPHANED_MANAGED: 1,
    });
    expect(drift.unrelated).toBe(1);
    expect(vercel.requests.every((r) => r.startsWith('GET '))).toBe(true);
  });

  it('reports a deleted target', async () => {
    const w = await world();
    const { path } = await linked(w);
    vercel.projects.delete('prj_web');
    expect((await report(path, w.lead)).status).toBe('TARGET_MISSING');
  });

  it('reconciles only after a dry run, and leaves unmanaged variables alone', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path } = await linked(w);
    await enqueue(w, path);
    await drain();
    vercel.addVariable('prj_web', { key: 'UNRELATED', target: ['preview'] });
    const project = vercel.projects.get('prj_web');
    if (project) project.env = project.env.filter((v) => v.key !== 'A');
    const drift = await report(path, w.lead);
    await api.stepUp(w.lead);
    const queued = await api.ok(
      api.call(w.lead, 'post', `${path}/jobs`, { planHash: drift.planHash, reconcile: true }),
      202,
      syncJobSchema,
    );
    expect(queued.trigger).toBe('RECONCILIATION');
    await drain();
    expect(written()).toEqual(['A', 'UNRELATED']);
  });

  it('reports drift from a schedule without writing, and notifies its creator', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { connection, mapping } = await linked(w);
    await api.stepUp(w.lead);
    const created = await api.ok(
      api.call(w.lead, 'post', `${w.base}/automation-rules`, {
        name: 'Nightly drift',
        integrationId: connection.id,
        mappingId: mapping.id,
        trigger: 'RECONCILIATION',
        intervalMinutes: 1440,
        enabled: true,
      }),
      201,
      automationRuleSchema,
    );
    await h.db.integrationAutomationRule.update({
      where: { id: created.id },
      data: { nextEvaluationAt: new Date(1000) },
    });
    await h.app.get(AutomationService).evaluateDue(new Date(), 5);
    expect(vercel.writes).toBe(0);
    expect(await h.db.integrationSyncJob.count()).toBe(0);
    const stored = await h.db.integrationEnvironmentMapping.findUniqueOrThrow({
      where: { id: mapping.id },
    });
    expect(stored.driftSummary).toMatchObject({ status: 'DRIFTED', NOT_SYNCED: 1 });
    const inbox = await api.ok(
      api.call(w.lead, 'get', '/notifications'),
      200,
      notificationListSchema,
    );
    expect(inbox.items.map((n) => n.type)).toContain('integration.drift_detected');
  });
});

describe('notifications', () => {
  const inbox = (user: TestUser, query = '') =>
    api.ok(api.call(user, 'get', `/notifications${query}`), 200, notificationListSchema);

  async function failingSync(w: World, path: string, key: string) {
    await secret(w, w.dev, key);
    vercel.rejectKeys.add(key);
    await enqueue(w, path);
    await drain();
  }

  it('deduplicates a repeating failure', async () => {
    const w = await world();
    const { path } = await linked(w);
    await failingSync(w, path, 'A');
    await failingSync(w, path, 'B');
    const failures = (await inbox(w.lead)).items.filter(
      (n) => n.type === 'integration.sync_failed',
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]?.link).toContain('/integrations/jobs/');
    expect(JSON.stringify(failures)).not.toContain(VALUE);
  });

  it('respects a muted category and marks things read', async () => {
    const w = await world();
    const { path } = await linked(w);
    await api.ok(
      api.call(w.lead, 'put', '/notifications/preferences', {
        items: [{ category: 'integration_failures', inApp: false }],
      }),
      200,
      notificationPreferenceListSchema,
    );
    await failingSync(w, path, 'A');
    expect((await inbox(w.lead)).total).toBe(0);
    await api.ok(
      api.call(w.lead, 'put', '/notifications/preferences', {
        items: [{ category: 'integration_failures', inApp: true }],
      }),
      200,
    );
    await h.db.notification.deleteMany();
    await failingSync(w, path, 'B');
    const list = await inbox(w.lead);
    expect(list.unread).toBe(1);
    await api.ok(api.call(w.lead, 'post', `/notifications/${list.items[0]?.id ?? ''}/read`), 204);
    expect((await inbox(w.lead)).unread).toBe(0);
    expect((await inbox(w.lead, '?unreadOnly=true')).total).toBe(0);
  });

  it('never reaches another person’s notifications', async () => {
    const w = await world();
    const { path } = await linked(w);
    await failingSync(w, path, 'A');
    const [own] = (await inbox(w.lead)).items;
    expect(
      await api.fails(api.call(w.owner, 'post', `/notifications/${own?.id ?? ''}/read`), 404),
    ).toBe('NOT_FOUND');
  });
});

describe('dashboard summary', () => {
  it('reports real records and no false connected state', async () => {
    const w = await world();
    await secret(w, w.dev, 'A');
    const { path, connection } = await linked(w);
    await enqueue(w, path);
    const summary = await api.ok(
      api.call(w.lead, 'get', `${w.base}/summary`),
      200,
      integrationSummarySchema,
    );
    expect(summary.connections).toHaveLength(1);
    expect(summary.connections[0]).toMatchObject({
      id: connection.id,
      health: 'UNKNOWN',
      linkedProject: 'web',
      pendingJobs: 1,
    });
    expect(summary.totals).toMatchObject({ pendingJobs: 1, failedLast24Hours: 0 });
    const docker = summary.providers.find((p) => p.key === 'docker');
    expect(docker).toMatchObject({ connectionKind: 'runtime_client', configured: null });
    expect(docker?.capabilities.credentialHealthChecks).toBe(false);
    const github = summary.providers.find((p) => p.key === 'github_actions');
    expect(github).toMatchObject({ connectionKind: 'federated_binding', configured: 0 });
    expect(github?.capabilities.credentialHealthChecks).toBe(false);
  });
});
