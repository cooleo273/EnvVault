import { generateKeyring, LocalKeyProvider } from '@envvault/crypto';
import { truncateAllTables } from '@envvault/database/testing';
import {
  type ChangeRequest,
  changeRequestSchema,
  NOTIFICATION_TYPES,
  notificationListSchema,
  snapshotSummarySchema,
} from '@envvault/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChangeRequestExecutor } from '../src/collaboration/change-request-executor.service.js';
import { ChangeRequestsService } from '../src/collaboration/change-requests.service.js';
import { CollaborationWorkerService } from '../src/collaboration/collaboration-worker.service.js';
import { SnapshotService } from '../src/intelligence/snapshot.service.js';
import { SecretVault } from '../src/secrets/secret-vault.service.js';
import { Harness, type TestUser } from './support/harness.js';
import { client } from './support/secrets-world.js';

// Synthetic values only.
const VALUE = 'synthetic-restore-value-5d1a90';
const NEXT = 'synthetic-restore-next-b27c4e';
const STALE_MS = 16 * 60_000;

let h: Harness;
let api: ReturnType<typeof client>;
let worker: CollaborationWorkerService;
let executor: ChangeRequestExecutor;
let snapshots: SnapshotService;
let requests: ChangeRequestsService;
let vault: SecretVault;

beforeAll(async () => {
  h = await Harness.start(
    { STEP_UP_RATE_LIMIT: '100' },
    {
      encryption: {
        status: 'ready',
        provider: new LocalKeyProvider(generateKeyring(), { nodeEnv: 'test' }),
      },
    },
  );
  api = client(h);
  worker = h.app.get(CollaborationWorkerService);
  executor = h.app.get(ChangeRequestExecutor);
  snapshots = h.app.get(SnapshotService);
  requests = h.app.get(ChangeRequestsService);
  vault = h.app.get(SecretVault);
});
afterAll(async () => {
  await h.stop();
});
beforeEach(async () => {
  await truncateAllTables(h.db);
});
afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * A protected Production holding KEPT (changed since the snapshot) and
 * ADDED_LATER (created since), with an approved request to restore the
 * snapshot. Restoring writes a third version of KEPT and deletes ADDED_LATER.
 */
async function approvedRestore() {
  const w = await api.world('restore');
  const member = async (label: string, role: string) => {
    const user = h.newUser(`restore-${label}`);
    await api.grant(w, w.prod, await api.addToProject(w, user, 'project-viewer'), role);
    return user;
  };
  const author = h.newUser('restore-author');
  await api.grant(
    w,
    w.prod,
    await api.addToProject(w, author, 'project-developer'),
    'environment-writer',
  );
  const first = await member('first', 'environment-approver');
  const second = await member('second', 'environment-approver');
  const applier = await member('applier', 'environment-releaser');
  const base = `/workspaces/${w.ws}/projects/${w.project}`;
  const environment = `${base}/environments/${w.prod}`;

  const kept = await api.createSecret(author, w.secrets(w.prod), {
    key: 'KEPT',
    value: VALUE,
    type: 'SECRET',
  });
  const snapshot = await api.ok(
    api.call(author, 'post', `${environment}/snapshots`, { description: 'Before release' }),
    201,
    snapshotSummarySchema,
  );
  await api.ok(
    api.call(author, 'patch', `${w.secrets(w.prod)}/${kept.id}`, {
      expectedRevision: 1,
      value: NEXT,
    }),
    200,
  );
  await api.createSecret(author, w.secrets(w.prod), {
    key: 'ADDED_LATER',
    value: VALUE,
    type: 'SECRET',
  });
  await h.db.environment.update({ where: { id: w.prod }, data: { requiredApprovals: 2 } });
  const request = await api.ok(
    api.call(author, 'post', `${environment}/change-requests`, {
      kind: 'SNAPSHOT_RESTORE',
      title: 'Roll back the release',
      snapshot: { snapshotId: snapshot.id },
    }),
    201,
    changeRequestSchema,
  );
  const stamp = { revision: request.revision, proposalDigest: request.proposalDigest };
  const path = `${base}/change-requests/${request.id}`;
  await api.ok(api.call(first, 'post', `${path}/approve`, stamp), 200);
  await api.ok(api.call(second, 'post', `${path}/approve`, stamp), 200);
  await api.stepUp(applier);
  return {
    author,
    applier,
    request,
    keptId: kept.id,
    apply: (user: TestUser = applier) => api.call(user, 'post', `${path}/apply`, stamp),
    read: () => api.ok(api.call(author, 'get', path), 200, changeRequestSchema),
  };
}
type Scene = Awaited<ReturnType<typeof approvedRestore>>;

/** What a restore changes, and what the request and its audit trail say happened. */
async function observed(scene: Scene) {
  const [live, versions, row, trail, restored] = await Promise.all([
    h.db.secret.count({ where: { deletedAt: null } }),
    h.db.secretVersion.count({ where: { secretId: scene.keptId } }),
    h.db.changeRequest.findUniqueOrThrow({ where: { id: scene.request.id } }),
    h.db.auditEvent.findMany({ where: { resourceId: scene.request.id }, select: { action: true } }),
    h.db.auditEvent.count({ where: { action: 'environment.snapshot_restored' } }),
  ]);
  const count = (action: string) => trail.filter((e) => e.action === action).length;
  return {
    restored: live === 1 && versions === 3,
    untouched: live === 2 && versions === 2,
    status: row.status,
    outcome: row.outcome as { code?: string | null; applied?: number } | null,
    started: count('change_request.execution_started'),
    applied: count('change_request.applied'),
    failed: count('change_request.failed'),
    restoreEvents: restored,
  };
}

const notified = async (user: TestUser, type: string) =>
  (await api.ok(api.call(user, 'get', '/notifications'), 200, notificationListSchema)).items.filter(
    (n) => n.type === type,
  ).length;

const later = () => new Date(Date.now() + STALE_MS);

/** Replaces a private method of the executor for one test. */
const stub = (name: 'finish' | 'announce', implementation: () => Promise<unknown>) =>
  vi
    .spyOn(executor as unknown as Record<typeof name, () => Promise<unknown>>, name)
    .mockImplementation(implementation);

describe('snapshot restore through a change request', () => {
  it('commits the restore and the applied request together', async () => {
    const scene = await approvedRestore();
    const restore = snapshots.restore.bind(snapshots);
    let statusAtCommit: string | undefined;
    vi.spyOn(snapshots, 'restore').mockImplementation(async (...args) => {
      const result = await restore(...args);
      statusAtCommit = (await observed(scene)).status;
      return result;
    });
    const applied = await api.ok(scene.apply(), 200, changeRequestSchema);
    expect(statusAtCommit).toBe('APPLIED');
    expect(applied).toMatchObject({ status: 'APPLIED', outcome: { applied: 2 } });
    expect(await observed(scene)).toMatchObject({
      restored: true,
      started: 1,
      applied: 1,
      failed: 0,
    });
  });

  it('stays applied when the process dies after the commit and before the reply', async () => {
    const scene = await approvedRestore();
    stub('announce', () => Promise.reject(new Error('process ended')));
    expect((await scene.apply()).status).toBe(500);

    const after = await observed(scene);
    expect(after).toMatchObject({
      restored: true,
      status: 'APPLIED',
      started: 1,
      applied: 1,
      failed: 0,
    });
    // The sweeper has nothing to fail, however late it runs.
    await worker.sweep(later());
    expect(await observed(scene)).toEqual(after);
    expect(await notified(scene.author, NOTIFICATION_TYPES.changeFailed)).toBe(0);
  });

  it('rolls the restore back when recording the outcome fails', async () => {
    const scene = await approvedRestore();
    const audit = requests.audit.bind(requests);
    vi.spyOn(requests, 'audit').mockImplementation((...args) =>
      args[3] === 'change_request.applied'
        ? Promise.reject(new Error('audit unavailable'))
        : audit(...args),
    );
    const response = await api.ok(scene.apply(), 200, changeRequestSchema);
    expect(response.status).toBe('FAILED');
    expect(await observed(scene)).toMatchObject({
      untouched: true,
      status: 'FAILED',
      outcome: { applied: 0 },
      applied: 0,
      failed: 1,
      restoreEvents: 0,
    });
    expect(await notified(scene.author, NOTIFICATION_TYPES.changeFailed)).toBe(1);
  });

  it('leaves nothing behind when the process dies inside the restore', async () => {
    const scene = await approvedRestore();
    const audit = requests.audit.bind(requests);
    vi.spyOn(requests, 'audit').mockImplementation((...args) =>
      args[3] === 'change_request.applied'
        ? Promise.reject(new Error('process ended'))
        : audit(...args),
    );
    // A dead process records no outcome either.
    stub('finish', () => Promise.resolve(false));
    await scene.apply();
    expect(await observed(scene)).toMatchObject({
      untouched: true,
      status: 'EXECUTING',
      applied: 0,
      failed: 0,
    });
    vi.restoreAllMocks();

    // Here the timeout is the truth: nothing was restored.
    await worker.sweep(later());
    expect(await observed(scene)).toMatchObject({
      untouched: true,
      status: 'FAILED',
      outcome: { code: 'EXECUTION_TIMEOUT' },
      failed: 1,
      restoreEvents: 0,
    });
    // A failed request is closed; trying again restores nothing.
    expect((await scene.apply()).status).toBe(409);
    expect((await observed(scene)).untouched).toBe(true);
  });

  it('is not failed by a sweep that runs while the restore is writing', async () => {
    const scene = await approvedRestore();
    const auditBatch = vault.auditBatch.bind(vault);
    let sweepMs = -1;
    let statusDuringSweep: string | undefined;
    vi.spyOn(vault, 'auditBatch').mockImplementation(async (...args) => {
      if (args[2] === 'environment.snapshot_restored') {
        const started = Date.now();
        await worker.sweep(later());
        sweepMs = Date.now() - started;
        statusDuringSweep = (await observed(scene)).status;
      }
      return auditBatch(...args);
    });
    const applied = await api.ok(scene.apply(), 200, changeRequestSchema);
    // The sweep found the row locked and moved on instead of waiting for it.
    expect(sweepMs).toBeGreaterThanOrEqual(0);
    expect(sweepMs).toBeLessThan(5_000);
    expect(statusDuringSweep).toBe('EXECUTING');
    expect(applied.status).toBe('APPLIED');
    expect(await observed(scene)).toMatchObject({
      restored: true,
      status: 'APPLIED',
      applied: 1,
      failed: 0,
    });
    expect(await notified(scene.author, NOTIFICATION_TYPES.changeFailed)).toBe(0);
  });

  it('restores nothing once the sweeper has failed the request', async () => {
    const scene = await approvedRestore();
    const restore = snapshots.restore.bind(snapshots);
    vi.spyOn(snapshots, 'restore').mockImplementation(async (...args) => {
      await worker.sweep(later());
      return restore(...args);
    });
    const response = await api.ok(scene.apply(), 200, changeRequestSchema);
    expect(response).toMatchObject({ status: 'FAILED', outcome: { code: 'EXECUTION_TIMEOUT' } });
    expect(await observed(scene)).toMatchObject({
      untouched: true,
      status: 'FAILED',
      applied: 0,
      // The sweeper's record is the only one: the executor lost and added nothing.
      failed: 1,
      restoreEvents: 0,
    });
    expect(await notified(scene.author, NOTIFICATION_TYPES.changeFailed)).toBe(1);
  });

  it('reports what is stored when the reply to the commit is lost', async () => {
    const scene = await approvedRestore();
    const restore = snapshots.restore.bind(snapshots);
    vi.spyOn(snapshots, 'restore').mockImplementation(async (...args) => {
      await restore(...args);
      throw new Error('connection closed');
    });
    const response = await api.ok(scene.apply(), 200, changeRequestSchema);
    expect(response).toMatchObject({ status: 'APPLIED', outcome: { applied: 2, code: null } });
    expect(await observed(scene)).toMatchObject({
      restored: true,
      status: 'APPLIED',
      applied: 1,
      failed: 0,
    });
    expect(await notified(scene.author, NOTIFICATION_TYPES.changeApplied)).toBe(1);
    expect(await notified(scene.author, NOTIFICATION_TYPES.changeFailed)).toBe(0);
  });

  it('restores once, however often it is applied', async () => {
    const scene = await approvedRestore();
    const statuses = (await Promise.all([scene.apply(), scene.apply()])).map((r) => r.status);
    expect(statuses.sort()).toEqual([200, 409]);
    const once = await observed(scene);
    expect(once).toMatchObject({ restored: true, status: 'APPLIED', started: 1, applied: 1 });

    expect((await scene.apply()).status).toBe(409);
    await worker.sweep(later());
    expect(await observed(scene)).toEqual(once);
    const request: ChangeRequest = await scene.read();
    expect(request.outcome?.applied).toBe(2);
  });
});
