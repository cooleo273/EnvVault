import { generateKeyring, LocalKeyProvider } from '@envvault/crypto';
import { truncateAllTables } from '@envvault/database/testing';
import {
  changeRequestSchema,
  detectionRuleListSchema,
  integrationConnectionSchema,
  integrationMappingSchema,
  lifecycleDefaultsSchema,
  lifecycleEntrySchema,
  lifecycleListSchema,
  lifecycleSummarySchema,
  notificationListSchema,
  revealedSecretSchema,
  rotationDetailSchema,
  rotationListSchema,
  rotationPreviewSchema,
  rotationProviderListSchema,
  rotationSchema,
  securityAlertListSchema,
  securityAlertSchema,
  securitySummarySchema,
  verificationResultSchema,
} from '@envvault/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SyncEngine } from '../src/integrations/sync-engine.service.js';
import { LifecycleWorkerService } from '../src/lifecycle/lifecycle-worker.service.js';
import type { MockProvider } from '../src/lifecycle/providers/mock.provider.js';
import { RotationProviders } from '../src/lifecycle/providers/registry.js';
import { RotationEngine } from '../src/lifecycle/rotation-engine.service.js';
import { Harness, type TestUser } from './support/harness.js';
import { MockVercel } from './support/mock-vercel.js';
import { client } from './support/secrets-world.js';

// Synthetic values and tokens only.
const VALUE = 'synthetic-lifecycle-value-7d21c4';
const NEXT = 'synthetic-lifecycle-next-b8e05a';
const TOKEN = 'synthetic-vercel-token-fedcba9876543210';
const DAY = 86_400_000;
const HOUR = 3_600_000;

let h: Harness;
let api: ReturnType<typeof client>;
let vercel: MockVercel;
let worker: LifecycleWorkerService;
let engine: RotationEngine;
let syncEngine: SyncEngine;
let mock: MockProvider;

beforeAll(async () => {
  vercel = await MockVercel.start();
  h = await Harness.start(
    {
      VERCEL_API_URL: vercel.url,
      STEP_UP_RATE_LIMIT: '100',
      ROTATION_RATE_LIMIT: '100',
      INTEGRATION_SYNC_RATE_LIMIT: '100',
    },
    {
      encryption: {
        status: 'ready',
        provider: new LocalKeyProvider(generateKeyring(), { nodeEnv: 'test' }),
      },
    },
  );
  api = client(h);
  worker = h.app.get(LifecycleWorkerService);
  engine = h.app.get(RotationEngine);
  syncEngine = h.app.get(SyncEngine);
  mock = h.app.get(RotationProviders).mock;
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

/**
 * Lead administers the project and holds direct rotate, write and export
 * grants on protected Production. Rotator may rotate there and nothing else.
 * Reviewer approves. Viewer sees keys only. Outsider is in the workspace
 * without the project.
 */
async function world(label = 'life') {
  const w = await api.world(label);
  const lead = h.newUser(`${label}-lead`);
  const leadMembership = await api.addToProject(w, lead, 'project-admin');
  for (const role of ['environment-rotator', 'environment-writer', 'environment-exporter']) {
    await api.grant(w, w.prod, leadMembership, role);
  }
  const rotator = h.newUser(`${label}-rotator`);
  const rotatorMembership = await api.addToProject(w, rotator, 'project-viewer');
  await api.grant(w, w.dev, rotatorMembership, 'environment-rotator');
  await api.grant(w, w.prod, rotatorMembership, 'environment-rotator');
  const reviewer = h.newUser(`${label}-reviewer`);
  const reviewerMembership = await api.addToProject(w, reviewer, 'project-viewer');
  await api.grant(w, w.prod, reviewerMembership, 'environment-approver');
  const viewer = h.newUser(`${label}-viewer`);
  const viewerMembership = await api.addToProject(w, viewer, 'project-viewer');
  const outsider = h.newUser(`${label}-outsider`);
  await api.join(w.owner, w.ws, outsider);
  const project = `/workspaces/${w.ws}/projects/${w.project}`;
  return {
    ...w,
    lead,
    leadMembership,
    rotator,
    reviewer,
    reviewerMembership,
    viewer,
    viewerMembership,
    outsider,
    base: project,
    env: (id: string) => `${project}/environments/${id}`,
    security: `/workspaces/${w.ws}/security`,
  };
}
type World = Awaited<ReturnType<typeof world>>;

const seed = (w: World, env: string, key = 'PAYMENT_API_KEY', value = VALUE) =>
  api.createSecret(w.lead, w.secrets(env), { key, value, type: 'SECRET' });

const policyPath = (w: World, env: string, id: string) => `${w.env(env)}/secrets/${id}/lifecycle`;

const putPolicy = (w: World, env: string, id: string, body: object = {}, user: TestUser = w.lead) =>
  api.ok(api.call(user, 'put', policyPath(w, env, id), body), 200, lifecycleEntrySchema);

const managed = (config: object = {}, extra: object = {}) => ({
  mode: 'MANAGED',
  provider: 'mock',
  providerConfig: config,
  ...extra,
});

const entry = (w: World, env: string, id: string, user: TestUser = w.lead) =>
  api.ok(api.call(user, 'get', policyPath(w, env, id)), 200, lifecycleEntrySchema);

const requestRotation = (
  w: World,
  env: string,
  id: string,
  body: object = {},
  user: TestUser = w.lead,
) => api.call(user, 'post', `${w.env(env)}/secrets/${id}/rotations`, body);

const rotate = (w: World, env: string, id: string, body: object = {}, user: TestUser = w.lead) =>
  api.ok(requestRotation(w, env, id, body, user), 201, rotationSchema);

const rotation = (w: World, env: string, id: string) =>
  api.ok(api.call(w.owner, 'get', `${w.env(env)}/rotations/${id}`), 200, rotationDetailSchema);

const retry = (w: World, env: string, id: string, body: object = {}, user: TestUser = w.lead) =>
  api.call(user, 'post', `${w.env(env)}/rotations/${id}/retry`, body);

async function reveal(w: World, env: string, id: string): Promise<string> {
  if (env === w.prod) await api.stepUp(w.lead);
  const body = await api.ok(
    api.call(w.lead, 'post', `${w.secrets(env)}/${id}/reveal`),
    200,
    revealedSecretSchema,
  );
  return body.value;
}

/** Runs everything claimable at `now` to the end of its attempt. */
async function run(now: Date = new Date()): Promise<void> {
  await worker.drain(now);
  await worker.settled();
}

/** Runs a rotation through its retries: each pass happens after the previous backoff. */
async function runThrough(passes: number, start: Date = new Date()): Promise<Date> {
  let at = start;
  for (let i = 0; i < passes; i += 1) {
    await run(at);
    at = new Date(at.getTime() + 2 * HOUR);
  }
  return at;
}

async function syncDrain(): Promise<void> {
  for (;;) {
    const id = await syncEngine.claim('sync-test-worker');
    if (!id) return;
    await syncEngine.run(id, 'sync-test-worker');
  }
}

const alerts = (w: World, query = '') =>
  api.ok(api.call(w.owner, 'get', `${w.security}/alerts${query}`), 200, securityAlertListSchema);

const notices = async (user: TestUser) =>
  (await api.ok(api.call(user, 'get', '/notifications'), 200, notificationListSchema)).items;

const userId = async (user: TestUser) =>
  (await h.db.user.findFirstOrThrow({ where: { email: user.email } })).id;

const auditOf = (action: string) => h.db.auditEvent.findMany({ where: { action } });

/** Everything a rotation can leave behind, as text, to search for a value. */
async function everythingStored(): Promise<string> {
  const [rotations, attempts, audit, notifications, alertRows, requests, policies] =
    await Promise.all([
      h.db.credentialRotation.findMany(),
      h.db.credentialRotationAttempt.findMany(),
      h.db.auditEvent.findMany(),
      h.db.notification.findMany(),
      h.db.securityAlert.findMany(),
      h.db.changeRequest.findMany(),
      h.db.secretRotationPolicy.findMany(),
    ]);
  return JSON.stringify(
    { rotations, attempts, audit, notifications, alertRows, requests, policies },
    (_key, value: unknown) =>
      typeof value === 'bigint'
        ? value.toString()
        : value instanceof Uint8Array
          ? Buffer.from(value).toString('latin1')
          : value,
  );
}

describe('lifecycle policies and status', () => {
  it('requires a policy, and reports an expiry nobody recorded as UNKNOWN', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    expect(await api.fails(requestRotation(w, w.dev, secret.id, { value: NEXT }), 409)).toBe(
      'LIFECYCLE_POLICY_REQUIRED',
    );
    const bare = await entry(w, w.dev, secret.id);
    expect(bare).toMatchObject({ status: 'UNKNOWN', health: 'UNKNOWN', policy: null });

    const created = await putPolicy(w, w.dev, secret.id, { category: 'API_KEY' });
    expect(created).toMatchObject({ status: 'UNKNOWN', health: 'UNKNOWN', rotationDue: false });
    expect(created.policy).toMatchObject({
      expiresAt: null,
      expirySource: null,
      autoRotate: false,
      mode: 'MANUAL',
      nextRotationAt: null,
    });
    expect(JSON.stringify(created)).not.toContain(VALUE);
    expect(await auditOf('lifecycle.policy_created')).toHaveLength(1);
  });

  it('calculates health from the recorded expiry and the effective thresholds', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();

    expect(await putPolicy(w, w.dev, secret.id, { expiresAt: at(200) })).toMatchObject({
      status: 'ACTIVE',
      policy: { expirySource: 'MANUAL' },
    });
    expect(await putPolicy(w, w.dev, secret.id, { expiresAt: at(20) })).toMatchObject({
      status: 'EXPIRING_SOON',
    });
    expect(
      await putPolicy(w, w.dev, secret.id, { expiresAt: at(20), warningDays: [7, 1] }),
    ).toMatchObject({ status: 'ACTIVE' });
    expect(await putPolicy(w, w.dev, secret.id, { expiresAt: at(-1) })).toMatchObject({
      status: 'EXPIRED',
      health: 'EXPIRED',
    });

    const listed = await api.ok(
      api.call(w.lead, 'get', `/workspaces/${w.ws}/lifecycle?status=EXPIRED`),
      200,
      lifecycleListSchema,
    );
    expect(listed.items.map((i) => i.secret.id)).toEqual([secret.id]);
    const summary = await api.ok(
      api.call(w.lead, 'get', `/workspaces/${w.ws}/lifecycle/summary`),
      200,
      lifecycleSummarySchema,
    );
    expect(summary).toMatchObject({ managed: 1, expired: 1, expiringSoon: 0, unknownExpiry: 0 });
  });

  it('inherits thresholds, interval and approval from the environment, and says where each came from', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    const builtIn = await putPolicy(w, w.dev, secret.id, {});
    expect(builtIn.policy?.effective).toMatchObject({
      warningDays: [30, 14, 7, 1],
      warningDaysSource: 'DEFAULT',
      rotationIntervalSource: 'NONE',
      requireApproval: false,
    });

    await api.ok(
      api.call(w.lead, 'put', `${w.env(w.dev)}/lifecycle/defaults`, {
        warningDays: [60, 10],
        rotationIntervalDays: 90,
        requireApproval: true,
      }),
      200,
      lifecycleDefaultsSchema,
    );
    const inherited = await entry(w, w.dev, secret.id);
    expect(inherited.policy?.effective).toMatchObject({
      warningDays: [60, 10],
      warningDaysSource: 'ENVIRONMENT',
      rotationIntervalDays: 90,
      rotationIntervalSource: 'ENVIRONMENT',
      requireApproval: true,
      approvalSources: ['ENVIRONMENT'],
    });
    expect(inherited.policy?.nextRotationAt).not.toBeNull();

    const own = await putPolicy(w, w.dev, secret.id, {
      warningDays: [5],
      rotationIntervalDays: 30,
    });
    expect(own.policy?.effective).toMatchObject({
      warningDays: [5],
      warningDaysSource: 'POLICY',
      rotationIntervalDays: 30,
      rotationIntervalSource: 'POLICY',
      requireApproval: true,
    });
  });

  it('refuses unknown or unavailable providers and any setting that is not on the list', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    const put = (body: object) => api.call(w.lead, 'put', policyPath(w, w.dev, secret.id), body);

    expect(await api.fails(put({ mode: 'MANAGED', provider: 'nowhere' }), 422)).toBe(
      'ROTATION_PROVIDER_INVALID',
    );
    expect(await api.fails(put({ mode: 'MANAGED', provider: 'vercel_token' }), 422)).toBe(
      'ROTATION_PROVIDER_INVALID',
    );
    for (const config of [
      { url: 'http://169.254.169.254/latest/meta-data' },
      { endpoint: 'http://localhost:5432' },
      { host: '10.0.0.1' },
    ]) {
      expect(await api.fails(put(managed(config)), 422)).toBe('ROTATION_PROVIDER_INVALID');
    }
    expect((await put({ mode: 'MANUAL', autoRotate: true })).status).toBe(400);
    expect((await put(managed({}, { autoRotate: true }))).status).toBe(400);
    expect(await h.db.secretRotationPolicy.count()).toBe(0);

    const providers = await api.ok(
      api.call(w.lead, 'get', `/workspaces/${w.ws}/lifecycle/providers`),
      200,
      rotationProviderListSchema,
    );
    const scaffold = providers.items.find((p) => p.key === 'vercel_token');
    expect(scaffold).toMatchObject({ available: false });
    expect(scaffold?.unavailableReason).toBeTruthy();
    expect(providers.items.find((p) => p.key === 'mock')).toMatchObject({ available: true });
  });

  it('keeps policies with the people allowed to manage them, in their own tenant', async () => {
    const w = await world();
    const other = await world('rival');
    const secret = await seed(w, w.dev);
    await putPolicy(w, w.dev, secret.id, {});

    expect(
      await api.fails(api.call(w.viewer, 'put', policyPath(w, w.dev, secret.id), {}), 403),
    ).toBe('FORBIDDEN');
    expect(await auditOf('lifecycle.access_denied')).toHaveLength(1);
    expect(
      await api.fails(api.call(w.rotator, 'delete', policyPath(w, w.dev, secret.id)), 403),
    ).toBe('FORBIDDEN');
    expect(
      (await api.call(w.outsider, 'get', policyPath(w, w.dev, secret.id))).status,
    ).toBeGreaterThanOrEqual(403);
    for (const path of [
      policyPath(w, w.dev, secret.id),
      `${w.env(w.dev)}/lifecycle`,
      `/workspaces/${w.ws}/lifecycle`,
      `${w.security}/alerts`,
    ]) {
      expect((await api.call(other.owner, 'get', path)).status).toBe(404);
    }
    // A secret of another tenant addressed through one's own environment.
    expect(
      (await api.call(other.lead, 'put', policyPath(other, other.dev, secret.id), {})).status,
    ).toBe(404);
    const mine = await api.ok(
      api.call(other.owner, 'get', `/workspaces/${other.ws}/lifecycle?managedOnly=false`),
      200,
      lifecycleListSchema,
    );
    expect(mine.items).toHaveLength(0);

    // The workspace list shows an outsider nothing from a project they are not in.
    const hidden = await api.ok(
      api.call(w.outsider, 'get', `/workspaces/${w.ws}/lifecycle`),
      200,
      lifecycleListSchema,
    );
    expect(hidden).toMatchObject({ items: [], total: 0 });
  });
});

describe('rotation', () => {
  it('stores a replacement supplied by hand as a new version and returns it to nobody', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    await putPolicy(w, w.dev, secret.id, {
      rotationIntervalDays: 30,
      ownerUserId: await userId(w.viewer),
    });

    expect(await api.fails(requestRotation(w, w.dev, secret.id, {}), 422)).toBe(
      'ROTATION_VALUE_REQUIRED',
    );
    const queued = await rotate(w, w.dev, secret.id, { value: NEXT, reason: 'Quarterly' });
    expect(queued).toMatchObject({ status: 'QUEUED', mode: 'MANUAL', trigger: 'MANUAL' });
    expect(JSON.stringify(queued)).not.toContain(NEXT);
    expect(await reveal(w, w.dev, secret.id)).toBe(VALUE);

    await run();
    const done = await rotation(w, w.dev, queued.id);
    expect(done).toMatchObject({
      status: 'SUCCEEDED',
      step: 'COMPLETE',
      previousVersion: 1,
      newVersion: 2,
      // Nothing checked it, so nothing calls it valid.
      validation: 'UNVERIFIABLE',
    });
    expect(done.attempts).toHaveLength(1);
    expect(await reveal(w, w.dev, secret.id)).toBe(NEXT);

    const after = await entry(w, w.dev, secret.id);
    expect(after.policy?.lastRotatedAt).not.toBeNull();
    expect(after.policy?.verification.status).toBe('UNVERIFIABLE');
    expect(after.secret.currentVersion).toBe(2);
    expect(await h.db.secretVersion.count({ where: { secretId: secret.id } })).toBe(2);

    const stored = await everythingStored();
    expect(stored).not.toContain(NEXT);
    expect(stored).not.toContain(VALUE);
    const row = await h.db.credentialRotation.findUniqueOrThrow({ where: { id: queued.id } });
    expect(row.stagedVersionId).toBeNull();
    expect((await auditOf('secret.rotated'))[0]?.metadata).toMatchObject({ version: 2 });
    expect((await notices(w.lead)).some((n) => n.type === 'rotation.completed')).toBe(true);
    // The owner hears that it started; the requester, who started it, does not.
    expect((await notices(w.viewer)).filter((n) => n.type === 'rotation.started')).toHaveLength(1);
    expect((await notices(w.lead)).some((n) => n.type === 'rotation.started')).toBe(false);
  });

  it('revokes the previous managed credential only after the replacement is validated, stored and activated', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    await putPolicy(w, w.dev, secret.id, managed({ ttlDays: 90 }));
    expect(await api.fails(requestRotation(w, w.dev, secret.id, { value: NEXT }), 422)).toBe(
      'ROTATION_VALUE_NOT_ALLOWED',
    );

    const first = await rotate(w, w.dev, secret.id);
    await run();
    expect(await rotation(w, w.dev, first.id)).toMatchObject({
      status: 'SUCCEEDED',
      validation: 'VALID',
      external: { created: true, activated: true, previousRevoked: false },
    });
    const [original] = mock.inspect(secret.id);
    expect(original).toMatchObject({ state: 'ACTIVE' });
    const firstValue = await reveal(w, w.dev, secret.id);
    expect(firstValue).toMatch(/^mock_/);
    const policy = (await entry(w, w.dev, secret.id)).policy;
    expect(policy).toMatchObject({
      externalCredentialId: original?.id,
      expirySource: 'PROVIDER',
      verification: { status: 'VALID' },
    });
    expect(policy?.expiresAt).not.toBeNull();

    const second = await rotate(w, w.dev, secret.id);
    await run();
    expect(await rotation(w, w.dev, second.id)).toMatchObject({
      status: 'SUCCEEDED',
      newVersion: 3,
      external: { created: true, activated: true, previousRevoked: true },
    });
    const held = mock.inspect(secret.id);
    expect(held.find((c) => c.id === original?.id)?.state).toBe('REVOKED');
    expect(held.filter((c) => c.state === 'ACTIVE')).toHaveLength(1);
    const secondValue = await reveal(w, w.dev, secret.id);
    expect(secondValue).not.toBe(firstValue);
    const stored = await everythingStored();
    expect(stored).not.toContain(firstValue);
    expect(stored).not.toContain(secondValue);
  });

  it('allows one rotation per credential, also when two requests race', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    await putPolicy(w, w.dev, secret.id, managed());

    const results = await Promise.all(
      Array.from({ length: 6 }, () => requestRotation(w, w.dev, secret.id)),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(5);
    expect(await api.fails(requestRotation(w, w.dev, secret.id), 409)).toBe('ROTATION_IN_PROGRESS');
    expect(await h.db.credentialRotation.count()).toBe(1);

    // Two workers draining at once still run it once.
    const [, claimed] = await Promise.all([worker.drain(), engine.claim('second-worker')]);
    if (claimed) await engine.run(claimed, 'second-worker');
    await worker.settled();
    expect(await engine.claim('third-worker')).toBeNull();
    expect(mock.inspect(secret.id)).toHaveLength(1);
    expect(await h.db.secretVersion.count({ where: { secretId: secret.id } })).toBe(2);
  });

  it('leaves the stored value and the previous credential alone when validation fails', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    await putPolicy(w, w.dev, secret.id, managed());
    await rotate(w, w.dev, secret.id);
    await run();
    const good = await reveal(w, w.dev, secret.id);
    const [original] = mock.inspect(secret.id);

    await putPolicy(w, w.dev, secret.id, managed({ validity: 'insufficient_scope' }));
    const bad = await rotate(w, w.dev, secret.id);
    await run();
    const failed = await rotation(w, w.dev, bad.id);
    expect(failed).toMatchObject({
      status: 'FAILED',
      validation: 'INSUFFICIENT_SCOPE',
      errorCode: 'ROTATION_VALIDATION_FAILED',
      newVersion: null,
      external: { created: true, previousRevoked: false, replacementRevoked: true },
    });
    expect(await reveal(w, w.dev, secret.id)).toBe(good);
    const held = mock.inspect(secret.id);
    expect(held.find((c) => c.id === original?.id)?.state).toBe('ACTIVE');
    expect(held.find((c) => c.rotationId === bad.id)?.state).toBe('REVOKED');
    expect(await entry(w, w.dev, secret.id)).toMatchObject({ workflow: 'VALIDATION_FAILED' });
    expect((await entry(w, w.dev, secret.id)).status).toBe('VALIDATION_FAILED');

    const raised = await alerts(w, '?type=rotation.validation_failed');
    expect(raised.items).toHaveLength(1);
    expect(raised.items[0]).toMatchObject({ kind: 'EVENT', severity: 'HIGH', rotationId: bad.id });
    expect(
      (await notices(w.lead)).filter((n) => n.type === 'rotation.validation_failed'),
    ).toHaveLength(1);
  });

  it('fails at once when the provider refuses, and retries a bounded number of times when it is down', async () => {
    const w = await world();
    const refused = await seed(w, w.dev, 'REFUSED_KEY');
    await putPolicy(w, w.dev, refused.id, managed({ failAt: 'create', failWith: 'permanent' }));
    const one = await rotate(w, w.dev, refused.id);
    await run();
    expect(await rotation(w, w.dev, one.id)).toMatchObject({
      status: 'FAILED',
      errorCode: 'ROTATION_PROVIDER_FAILED',
      attempt: 1,
    });
    expect(mock.inspect(refused.id)).toHaveLength(0);
    expect(await reveal(w, w.dev, refused.id)).toBe(VALUE);

    const flaky = await seed(w, w.dev, 'FLAKY_KEY');
    await putPolicy(w, w.dev, flaky.id, managed({ failAt: 'create', failTimes: 2 }));
    const two = await rotate(w, w.dev, flaky.id);
    const start = new Date();
    await run(start);
    const waiting = await rotation(w, w.dev, two.id);
    expect(waiting).toMatchObject({ status: 'RETRY_SCHEDULED', attempt: 1 });
    expect(new Date(waiting.scheduledAt).getTime()).toBeGreaterThan(start.getTime());
    // Not due yet: nothing runs.
    await run(start);
    expect((await rotation(w, w.dev, two.id)).attempt).toBe(1);
    await runThrough(3, new Date(start.getTime() + 2 * HOUR));
    expect(await rotation(w, w.dev, two.id)).toMatchObject({ status: 'SUCCEEDED', attempt: 3 });
    expect(mock.inspect(flaky.id)).toHaveLength(1);

    const down = await seed(w, w.dev, 'OUTAGE_KEY');
    await putPolicy(w, w.dev, down.id, managed({ failAt: 'create' }));
    const three = await rotate(w, w.dev, down.id);
    await runThrough(8);
    const exhausted = await rotation(w, w.dev, three.id);
    expect(exhausted).toMatchObject({ status: 'FAILED', attempt: 5, maxAttempts: 5 });
    expect(exhausted.attempts).toHaveLength(5);
    expect(await reveal(w, w.dev, down.id)).toBe(VALUE);
    expect((await alerts(w, '?type=rotation.failed')).total).toBe(2);
  });

  it('does not create again after an unanswered request unless that is known to be safe', async () => {
    const w = await world();

    // The provider deduplicates: the retry receives the credential the first call issued.
    const dedupe = await seed(w, w.dev, 'DEDUPE_KEY');
    await putPolicy(
      w,
      w.dev,
      dedupe.id,
      managed({ failAt: 'create', failWith: 'timeout', failTimes: 1 }),
    );
    const one = await rotate(w, w.dev, dedupe.id);
    await runThrough(2);
    expect(await rotation(w, w.dev, one.id)).toMatchObject({ status: 'SUCCEEDED', attempt: 2 });
    expect(mock.inspect(dedupe.id)).toHaveLength(1);

    // It does not, but the orphan can be found and revoked while the old credential still works.
    const orphan = await seed(w, w.dev, 'ORPHAN_KEY');
    await putPolicy(
      w,
      w.dev,
      orphan.id,
      managed({ failAt: 'create', failWith: 'timeout', failTimes: 1, idempotent: false }),
    );
    const two = await rotate(w, w.dev, orphan.id);
    await runThrough(2);
    expect(await rotation(w, w.dev, two.id)).toMatchObject({ status: 'SUCCEEDED' });
    expect(
      mock
        .inspect(orphan.id)
        .map((c) => c.state)
        .sort(),
    ).toEqual(['ACTIVE', 'REVOKED']);

    // Neither: the provider already ended the old credential. A person has to look.
    const blind = await seed(w, w.dev, 'BLIND_KEY');
    await putPolicy(
      w,
      w.dev,
      blind.id,
      managed({ failAt: 'create', failWith: 'timeout', idempotent: false, overlap: false }),
    );
    expect(await api.fails(requestRotation(w, w.dev, blind.id), 422)).toBe(
      'ROTATION_PLAN_REQUIRED',
    );
    const three = await rotate(w, w.dev, blind.id, { acceptDowntime: true });
    await runThrough(3);
    const stuck = await rotation(w, w.dev, three.id);
    expect(stuck).toMatchObject({
      status: 'NEEDS_ATTENTION',
      attempt: 1,
      errorCode: 'ROTATION_OUTCOME_UNCERTAIN',
      external: { uncertainStep: 'CREATE' },
      can: { retry: true },
    });
    expect(mock.inspect(blind.id)).toHaveLength(1);
    expect(await entry(w, w.dev, blind.id)).toMatchObject({ status: 'ROTATION_FAILED' });
    expect((await alerts(w, '?type=rotation.needs_attention')).items[0]).toMatchObject({
      severity: 'CRITICAL',
    });
    // It holds the slot until someone acknowledges what they found.
    expect(
      await api.fails(requestRotation(w, w.dev, blind.id, { acceptDowntime: true }), 409),
    ).toBe('ROTATION_IN_PROGRESS');
    expect(await api.fails(retry(w, w.dev, three.id, {}), 422)).toBe(
      'ROTATION_ACKNOWLEDGEMENT_REQUIRED',
    );
    await putPolicy(w, w.dev, blind.id, managed({ overlap: false }));
    const again = await api.ok(
      retry(w, w.dev, three.id, { acknowledgeExternalState: true }),
      200,
      rotationSchema,
    );
    expect(again).toMatchObject({ trigger: 'RETRY', retryOfId: three.id, status: 'QUEUED' });
    expect(await auditOf('rotation.external_state_acknowledged')).toHaveLength(1);
    await run();
    expect(await rotation(w, w.dev, again.id)).toMatchObject({ status: 'SUCCEEDED' });
  });

  it('recovers a rotation whose worker died, and stops where repeating a step would be a guess', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    await putPolicy(w, w.dev, secret.id, managed());
    const lost = await rotate(w, w.dev, secret.id);
    const start = new Date();
    expect(await engine.claim('dead-worker', lost.id, start)).toBe(lost.id);
    // A live lease is left alone.
    await worker.tick(start);
    expect(await rotation(w, w.dev, lost.id)).toMatchObject({ status: 'RUNNING' });

    const later = new Date(start.getTime() + 5 * 60_000);
    await worker.tick(later);
    await worker.settled();
    const recovered = await rotation(w, w.dev, lost.id);
    expect(recovered.attempts[0]).toMatchObject({ status: 'ABANDONED' });
    expect((await auditOf('rotation.recovered'))[0]?.metadata).toMatchObject({
      rotationId: lost.id,
    });
    await runThrough(2, new Date(later.getTime() + 2 * HOUR));
    expect(await rotation(w, w.dev, lost.id)).toMatchObject({ status: 'SUCCEEDED', attempt: 2 });
    expect(mock.inspect(secret.id)).toHaveLength(1);

    // Died while the provider was activating: nobody knows whether it did.
    const second = await rotate(w, w.dev, secret.id);
    const again = new Date(later.getTime() + DAY);
    expect(await engine.claim('dead-worker', second.id, again)).toBe(second.id);
    await h.db.credentialRotationAttempt.updateMany({
      where: { rotationId: second.id },
      data: { inFlightStep: 'ACTIVATE' },
    });
    await worker.tick(new Date(again.getTime() + 5 * 60_000));
    await worker.settled();
    expect(await rotation(w, w.dev, second.id)).toMatchObject({
      status: 'NEEDS_ATTENTION',
      external: { uncertainStep: 'ACTIVATE', previousRevoked: false },
    });
    expect(mock.inspect(secret.id).filter((c) => c.state === 'ACTIVE')).toHaveLength(1);
  });

  it('reports a failed revocation as partial and finishes it on retry', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    await putPolicy(w, w.dev, secret.id, managed());
    await rotate(w, w.dev, secret.id);
    await run();
    const [original] = mock.inspect(secret.id);

    await putPolicy(w, w.dev, secret.id, managed({ failAt: 'revoke', failWith: 'permanent' }));
    const second = await rotate(w, w.dev, secret.id);
    await run();
    const partial = await rotation(w, w.dev, second.id);
    expect(partial).toMatchObject({
      status: 'PARTIAL',
      step: 'REVOKE',
      errorCode: 'ROTATION_REVOCATION_FAILED',
      newVersion: 3,
      external: { activated: true, previousRevoked: false },
      can: { retry: true, cancel: false },
    });
    expect(mock.inspect(secret.id).find((c) => c.id === original?.id)?.state).toBe('ACTIVE');
    expect((await alerts(w, '?type=rotation.revocation_failed')).total).toBe(1);
    expect(
      await api.fails(
        api.call(w.lead, 'post', `${w.env(w.dev)}/rotations/${second.id}/cancel`),
        409,
      ),
    ).toBe('ROTATION_NOT_CANCELLABLE');

    await putPolicy(w, w.dev, secret.id, managed());
    expect(await api.ok(retry(w, w.dev, second.id), 200, rotationSchema)).toMatchObject({
      id: second.id,
      status: 'QUEUED',
    });
    await run();
    expect(await rotation(w, w.dev, second.id)).toMatchObject({
      status: 'SUCCEEDED',
      newVersion: 3,
      external: { previousRevoked: true },
    });
    expect(mock.inspect(secret.id).find((c) => c.id === original?.id)?.state).toBe('REVOKED');
    expect(await h.db.secretVersion.count({ where: { secretId: secret.id } })).toBe(3);
  });

  it('keeps the previous credential through the grace period', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    await putPolicy(w, w.dev, secret.id, managed({}, { graceHours: 2 }));
    await rotate(w, w.dev, secret.id);
    await run();
    const [original] = mock.inspect(secret.id);

    const second = await rotate(w, w.dev, secret.id);
    const start = new Date();
    await run(start);
    expect(await rotation(w, w.dev, second.id)).toMatchObject({
      status: 'WAITING',
      waitingFor: 'GRACE_PERIOD',
      newVersion: 3,
    });
    await run(new Date(start.getTime() + HOUR));
    expect(mock.inspect(secret.id).find((c) => c.id === original?.id)?.state).toBe('ACTIVE');
    await run(new Date(start.getTime() + 3 * HOUR));
    expect(await rotation(w, w.dev, second.id)).toMatchObject({ status: 'SUCCEEDED' });
    expect(mock.inspect(secret.id).find((c) => c.id === original?.id)?.state).toBe('REVOKED');
  });

  it('cancels before the replacement is stored and not after', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    await putPolicy(w, w.dev, secret.id, managed());
    const queued = await rotate(w, w.dev, secret.id);
    const cancel = (id: string, user: TestUser = w.lead) =>
      api.call(user, 'post', `${w.env(w.dev)}/rotations/${id}/cancel`);

    expect(await api.fails(cancel(queued.id, w.viewer), 403)).toBe('FORBIDDEN');
    expect(await api.ok(cancel(queued.id), 200, rotationDetailSchema)).toMatchObject({
      status: 'CANCELLED',
    });
    await run();
    expect(mock.inspect(secret.id)).toHaveLength(0);
    expect(await reveal(w, w.dev, secret.id)).toBe(VALUE);

    const next = await rotate(w, w.dev, secret.id);
    await run();
    expect(await api.fails(cancel(next.id), 409)).toBe('ROTATION_NOT_CANCELLABLE');
    const listed = await api.ok(
      api.call(w.lead, 'get', `${w.env(w.dev)}/secrets/${secret.id}/rotations`),
      200,
      rotationListSchema,
    );
    expect(listed.items.map((r) => r.status).sort()).toEqual(['CANCELLED', 'SUCCEEDED']);
  });

  it('stops a queued rotation when its requester lost access in the meantime', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    await putPolicy(w, w.dev, secret.id, managed());
    const queued = await rotate(w, w.dev, secret.id, {}, w.rotator);
    await h.db.accessPolicy.deleteMany({ where: { environmentId: w.dev } });

    await run();
    expect(await rotation(w, w.dev, queued.id)).toMatchObject({
      status: 'FAILED',
      errorCode: 'ROTATION_NOT_AUTHORIZED',
      newVersion: null,
    });
    expect(mock.inspect(secret.id)).toHaveLength(0);
    expect(await reveal(w, w.dev, secret.id)).toBe(VALUE);
  });
});

describe('who may rotate', () => {
  it('needs secret:rotate, and secret:write as well for a value of the person’s choosing', async () => {
    const w = await world();
    const manual = await seed(w, w.dev, 'MANUAL_KEY');
    await putPolicy(w, w.dev, manual.id, {});
    const auto = await seed(w, w.dev, 'MANAGED_KEY');
    await putPolicy(w, w.dev, auto.id, managed());

    // Sees keys, holds no rotate permission.
    expect(await api.fails(requestRotation(w, w.dev, auto.id, {}, w.viewer), 403)).toBe(
      'FORBIDDEN',
    );
    expect(
      await api.fails(requestRotation(w, w.dev, manual.id, { value: NEXT }, w.viewer), 403),
    ).toBe('FORBIDDEN');
    // May rotate, may not choose the value.
    expect(
      await api.fails(requestRotation(w, w.dev, manual.id, { value: NEXT }, w.rotator), 403),
    ).toBe('FORBIDDEN');
    expect((await auditOf('secret.access_denied')).length).toBeGreaterThanOrEqual(3);
    expect(await h.db.credentialRotation.count()).toBe(0);

    const preview = await api.ok(
      api.call(w.rotator, 'get', `${w.env(w.dev)}/secrets/${auto.id}/rotations/preview`),
      200,
      rotationPreviewSchema,
    );
    expect(preview).toMatchObject({ mode: 'MANAGED', requiresApproval: false });
    const started = await rotate(w, w.dev, auto.id, {}, w.rotator);
    await run();
    const done = await api.ok(
      api.call(w.rotator, 'get', `${w.env(w.dev)}/rotations/${started.id}`),
      200,
      rotationDetailSchema,
    );
    expect(done.status).toBe('SUCCEEDED');

    // Rotating gave the rotator no way to read the old or the new value.
    const current = await reveal(w, w.dev, auto.id);
    expect(JSON.stringify(done)).not.toContain(current);
    expect(
      (await api.call(w.rotator, 'post', `${w.secrets(w.dev)}/${auto.id}/reveal`)).status,
    ).toBe(403);
    const seen = await api.ok(
      api.call(w.rotator, 'get', policyPath(w, w.dev, auto.id)),
      200,
      lifecycleEntrySchema,
    );
    expect(seen.can).toEqual({ manage: false, rotate: true });
    expect(JSON.stringify(seen)).not.toContain(current);
  });

  it('holds a rotation of a protected environment until someone else approves it', async () => {
    const w = await world();
    const secret = await seed(w, w.prod);
    await putPolicy(w, w.prod, secret.id, managed());
    await h.db.environment.update({ where: { id: w.prod }, data: { requiredApprovals: 1 } });

    expect(await api.fails(requestRotation(w, w.prod, secret.id), 403)).toBe('STEP_UP_REQUIRED');
    await api.stepUp(w.lead);
    expect(
      await api.fails(
        requestRotation(w, w.prod, secret.id, { reviewerIds: [await userId(w.viewer)] }),
        422,
      ),
    ).toBe('REVIEWER_NOT_ELIGIBLE');
    await api.stepUp(w.lead);
    const held = await rotate(w, w.prod, secret.id);
    expect(held).toMatchObject({ status: 'AWAITING_APPROVAL', can: { cancel: true } });
    expect(held.changeRequestId).not.toBeNull();
    expect(await entry(w, w.prod, secret.id)).toMatchObject({
      status: 'ROTATION_PENDING',
      activeRotationId: held.id,
    });
    expect((await notices(w.reviewer)).some((n) => n.type === 'rotation.approval_required')).toBe(
      true,
    );

    // A worker pass does not run it, however often it fires.
    await worker.tick();
    await worker.settled();
    expect(mock.inspect(secret.id)).toHaveLength(0);

    const requests = `${w.base}/change-requests`;
    const request = await api.ok(
      api.call(w.lead, 'get', `${requests}/${held.changeRequestId ?? ''}`),
      200,
      changeRequestSchema,
    );
    expect(request).toMatchObject({
      kind: 'SECRET_ROTATION',
      status: 'PENDING_REVIEW',
      rotation: { rotationId: held.id },
    });
    const stamp = { revision: request.revision, proposalDigest: request.proposalDigest };
    // Nobody approves their own rotation, and it cannot be applied like a value change.
    expect(
      (await api.call(w.lead, 'post', `${requests}/${request.id}/approve`, stamp)).status,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (await api.call(w.lead, 'post', `${requests}/${request.id}/apply`, stamp)).status,
    ).toBeGreaterThanOrEqual(400);
    expect((await rotation(w, w.prod, held.id)).status).toBe('AWAITING_APPROVAL');

    const approved = await api.ok(
      api.call(w.reviewer, 'post', `${requests}/${request.id}/approve`, stamp),
      200,
      changeRequestSchema,
    );
    expect(approved.status).toBe('APPLIED');
    expect(await rotation(w, w.prod, held.id)).toMatchObject({ status: 'QUEUED' });
    expect(await auditOf('rotation.approved')).toHaveLength(1);
    await run();
    expect(await rotation(w, w.prod, held.id)).toMatchObject({ status: 'SUCCEEDED' });
    expect(await reveal(w, w.prod, secret.id)).toMatch(/^mock_/);
  });

  it('cancels the rotation when its approval is rejected or runs out', async () => {
    const w = await world();
    const requests = `${w.base}/change-requests`;
    const rejected = await seed(w, w.prod, 'REJECTED_KEY');
    const expired = await seed(w, w.prod, 'EXPIRED_KEY');
    const forged = await seed(w, w.prod, 'FORGED_KEY');
    await putPolicy(w, w.prod, rejected.id, managed());
    await h.db.environment.update({ where: { id: w.prod }, data: { requiredApprovals: 1 } });
    await api.stepUp(w.lead);
    const one = await rotate(w, w.prod, rejected.id);
    const request = await api.ok(
      api.call(w.reviewer, 'get', `${requests}/${one.changeRequestId ?? ''}`),
      200,
      changeRequestSchema,
    );
    await api.ok(
      api.call(w.reviewer, 'post', `${requests}/${request.id}/reject`, {
        revision: request.revision,
        proposalDigest: request.proposalDigest,
        comment: 'Not during the freeze',
      }),
      200,
    );
    expect(await rotation(w, w.prod, one.id)).toMatchObject({ status: 'CANCELLED' });

    await putPolicy(w, w.prod, expired.id, managed());
    await api.stepUp(w.lead);
    const two = await rotate(w, w.prod, expired.id);
    await h.db.changeRequest.update({
      where: { id: two.changeRequestId ?? '' },
      data: { status: 'EXPIRED' },
    });
    await worker.tick();
    await worker.settled();
    expect(await rotation(w, w.prod, two.id)).toMatchObject({
      status: 'CANCELLED',
      errorCode: 'ROTATION_APPROVAL_MISSING',
    });

    // An approval that vanished after the rotation was queued stops it at the worker.
    await putPolicy(w, w.prod, forged.id, managed());
    await api.stepUp(w.lead);
    const three = await rotate(w, w.prod, forged.id);
    await h.db
      .$executeRaw`UPDATE credential_rotations SET status = 'QUEUED' WHERE id = ${three.id}::uuid`;
    await run();
    expect(await rotation(w, w.prod, three.id)).toMatchObject({
      status: 'FAILED',
      errorCode: 'ROTATION_APPROVAL_MISSING',
    });
    expect(mock.inspect(rejected.id)).toHaveLength(0);
    expect(mock.inspect(expired.id)).toHaveLength(0);
    expect(mock.inspect(forged.id)).toHaveLength(0);
  });
});

describe('scheduling', () => {
  const due = (id: string, at: Date) =>
    h.db.secretRotationPolicy.updateMany({ where: { secretId: id }, data: { nextRotationAt: at } });

  it('is off unless asked for, and then queues one rotation per due date', async () => {
    const w = await world();
    const idle = await seed(w, w.dev, 'IDLE_KEY');
    await putPolicy(w, w.dev, idle.id, managed({}, { rotationIntervalDays: 30 }));
    const auto = await seed(w, w.dev, 'AUTO_KEY');
    const created = await putPolicy(
      w,
      w.dev,
      auto.id,
      managed({}, { rotationIntervalDays: 30, autoRotate: true }),
    );
    expect(created.policy?.autoRotate).toBe(true);
    const now = new Date();
    await due(idle.id, new Date(now.getTime() - DAY));
    await due(auto.id, new Date(now.getTime() - DAY));

    // Several workers waking at the same moment.
    await Promise.all([worker.tick(now), worker.tick(now), worker.tick(now)]);
    await worker.settled();
    await worker.tick(new Date(now.getTime() + 30_000));
    await worker.settled();
    const rows = await h.db.credentialRotation.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ secretId: auto.id, trigger: 'SCHEDULED', status: 'SUCCEEDED' });
    expect(await entry(w, w.dev, idle.id)).toMatchObject({ rotationDue: true });
    const next = (await entry(w, w.dev, auto.id)).policy?.nextRotationAt;
    expect(new Date(next ?? 0).getTime()).toBeGreaterThan(now.getTime() + 29 * DAY);

    // A pause holds the schedule.
    await due(auto.id, new Date(now.getTime() - DAY));
    await api.ok(api.call(w.lead, 'post', `${policyPath(w, w.dev, auto.id)}/pause`), 200);
    await worker.tick(new Date(now.getTime() + 60_000));
    await worker.settled();
    expect(await h.db.credentialRotation.count()).toBe(1);
    await api.ok(api.call(w.lead, 'post', `${policyPath(w, w.dev, auto.id)}/resume`), 200);
  });

  it('does not start a second rotation for a due date whose rotation failed', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    await putPolicy(
      w,
      w.dev,
      secret.id,
      managed(
        { failAt: 'create', failWith: 'permanent' },
        { rotationIntervalDays: 30, autoRotate: true },
      ),
    );
    const now = new Date();
    await due(secret.id, new Date(now.getTime() - DAY));
    for (let i = 0; i < 4; i += 1) {
      await worker.tick(new Date(now.getTime() + i * 60_000));
      await worker.settled();
    }
    const rows = await h.db.credentialRotation.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'FAILED', trigger: 'SCHEDULED' });
    expect((await alerts(w, '?type=rotation.failed')).total).toBe(1);
  });

  it('never lets a timer rotate a protected environment without an approval', async () => {
    const w = await world();
    const secret = await seed(w, w.prod);
    await api.stepUp(w.lead);
    await putPolicy(
      w,
      w.prod,
      secret.id,
      managed({}, { rotationIntervalDays: 30, autoRotate: true }),
    );
    expect((await entry(w, w.prod, secret.id)).policy?.effective.requireApproval).toBe(false);
    const now = new Date();
    await due(secret.id, new Date(now.getTime() - DAY));

    await worker.tick(now);
    await worker.settled();
    await worker.tick(new Date(now.getTime() + 60_000));
    await worker.settled();
    const rows = await h.db.credentialRotation.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'AWAITING_APPROVAL', trigger: 'SCHEDULED' });
    expect(rows[0]?.changeRequestId).not.toBeNull();
    expect(mock.inspect(secret.id)).toHaveLength(0);
    expect(await reveal(w, w.prod, secret.id)).toBe(VALUE);

    // Forcing the row past its approval does not help: the worker reads the approval itself.
    await h.db
      .$executeRaw`UPDATE credential_rotations SET status = 'QUEUED' WHERE id = ${rows[0]?.id}::uuid`;
    await run(new Date(now.getTime() + 120_000));
    expect((await h.db.credentialRotation.findMany())[0]).toMatchObject({
      status: 'FAILED',
      errorCode: 'ROTATION_APPROVAL_MISSING',
    });
    expect(mock.inspect(secret.id)).toHaveLength(0);
  });

  it('refuses to schedule for someone who can no longer rotate, and says so', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    await putPolicy(
      w,
      w.dev,
      secret.id,
      managed({}, { rotationIntervalDays: 30, autoRotate: true }),
    );
    await h.db.projectMembership.deleteMany({
      where: { workspaceMembershipId: w.leadMembership },
    });
    const now = new Date();
    await due(secret.id, new Date(now.getTime() - DAY));
    await worker.tick(now);
    await worker.tick(new Date(now.getTime() + 60_000));
    await worker.settled();
    expect(await h.db.credentialRotation.count()).toBe(0);
    expect(await auditOf('rotation.schedule_refused')).not.toHaveLength(0);
    const raised = await alerts(w, '?type=rotation.failed');
    expect(raised.total).toBe(1);
    expect(raised.items[0]?.detail.errorCode).toBe('ROTATION_NOT_AUTHORIZED');
  });
});

describe('synchronisation after a rotation', () => {
  async function linked(w: World, env: string, target = 'PREVIEW') {
    await api.stepUp(w.lead);
    const connection = await api.ok(
      api.call(w.lead, 'post', `${w.base}/integrations/vercel`, {
        name: `Vercel ${target}`,
        token: TOKEN,
        teamId: 'team_a',
      }),
      201,
      integrationConnectionSchema,
    );
    await api.stepUp(w.lead);
    await api.ok(
      api.call(w.lead, 'put', `${w.base}/integrations/${connection.id}/vercel/project`, {
        projectId: 'prj_web',
      }),
      200,
    );
    await api.stepUp(w.lead);
    return api.ok(
      api.call(w.lead, 'post', `${w.base}/integrations/${connection.id}/mappings`, {
        environmentId: env,
        target,
      }),
      201,
      integrationMappingSchema,
    );
  }

  const remote = (key: string) => vercel.variables('prj_web').find((v) => v.key === key)?.value;

  it('synchronises the listed targets before the old credential is revoked', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    const mapping = await linked(w, w.dev);
    const other = await seed(w, w.dev, 'UNRELATED_KEY');
    await putPolicy(w, w.dev, other.id, {});
    await putPolicy(w, w.dev, secret.id, managed({}, { syncMappingIds: [mapping.id] }));
    await rotate(w, w.dev, secret.id);
    const start = new Date();
    await run(start);
    await syncDrain();
    await run(new Date(start.getTime() + 60_000));
    const [original] = mock.inspect(secret.id);

    const preview = await api.ok(
      api.call(w.lead, 'get', `${w.env(w.dev)}/secrets/${secret.id}/rotations/preview`),
      200,
      rotationPreviewSchema,
    );
    expect(preview.targets).toHaveLength(1);
    expect(preview.targets[0]).toMatchObject({ mappingId: mapping.id, authorized: true });

    const second = await rotate(w, w.dev, secret.id);
    const again = new Date(start.getTime() + HOUR);
    await run(again);
    const waiting = await rotation(w, w.dev, second.id);
    expect(waiting).toMatchObject({ status: 'WAITING', waitingFor: 'SYNC', newVersion: 3 });
    expect(waiting.targets[0]).toMatchObject({ status: 'PENDING' });
    expect(mock.inspect(secret.id).find((c) => c.id === original?.id)?.state).toBe('ACTIVE');

    await syncDrain();
    await run(new Date(again.getTime() + 60_000));
    const done = await rotation(w, w.dev, second.id);
    expect(done).toMatchObject({ status: 'SUCCEEDED', external: { previousRevoked: true } });
    // Accepted by the provider. Whether deployments picked it up is not claimed.
    expect(done.targets[0]).toMatchObject({ status: 'SYNCED', adoption: 'NOT_VERIFIABLE' });
    expect(remote('PAYMENT_API_KEY')).toBe(await reveal(w, w.dev, secret.id));
    expect(await h.db.integrationSyncJob.count()).toBe(2);
  });

  it('keeps the old credential and reports partial when a target does not take the value', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    const mapping = await linked(w, w.dev);
    await putPolicy(w, w.dev, secret.id, managed({}, { syncMappingIds: [mapping.id] }));
    await rotate(w, w.dev, secret.id);
    const start = new Date();
    await run(start);
    await syncDrain();
    await run(new Date(start.getTime() + 60_000));
    const [original] = mock.inspect(secret.id);

    vercel.rejectKeys.add('PAYMENT_API_KEY');
    const second = await rotate(w, w.dev, secret.id);
    const again = new Date(start.getTime() + HOUR);
    await run(again);
    await syncDrain();
    await run(new Date(again.getTime() + 60_000));
    const partial = await rotation(w, w.dev, second.id);
    expect(partial).toMatchObject({
      status: 'PARTIAL',
      step: 'SYNC',
      errorCode: 'ROTATION_SYNC_INCOMPLETE',
      newVersion: 3,
      external: { activated: false, previousRevoked: false },
    });
    expect(partial.targets[0]?.status).toBe('FAILED');
    expect(mock.inspect(secret.id).find((c) => c.id === original?.id)?.state).toBe('ACTIVE');
    expect((await alerts(w, '?type=rotation.sync_incomplete')).total).toBe(1);

    vercel.rejectKeys.clear();
    await api.ok(retry(w, w.dev, second.id), 200, rotationSchema);
    const third = new Date(again.getTime() + HOUR);
    await run(third);
    await syncDrain();
    await run(new Date(third.getTime() + 60_000));
    expect(await rotation(w, w.dev, second.id)).toMatchObject({
      status: 'SUCCEEDED',
      external: { previousRevoked: true },
    });
    expect(remote('PAYMENT_API_KEY')).toBe(await reveal(w, w.dev, secret.id));
  });

  it('does not send a value anywhere the requester could not export it to', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    const mapping = await linked(w, w.dev);
    const elsewhere = await linked(w, w.prod, 'PRODUCTION');

    // A mapping of another environment is not a target of this credential.
    expect(
      await api.fails(
        api.call(
          w.lead,
          'put',
          policyPath(w, w.dev, secret.id),
          managed({}, { syncMappingIds: [elsewhere.id] }),
        ),
        422,
      ),
    ).toBe('ROTATION_TARGET_INVALID');
    await putPolicy(w, w.dev, secret.id, managed({}, { syncMappingIds: [mapping.id] }));

    // The rotator may rotate, but holds neither secret:read nor secret:export.
    expect(await api.fails(requestRotation(w, w.dev, secret.id, {}, w.rotator), 403)).toBe(
      'ROTATION_NOT_AUTHORIZED',
    );
    const alone = await rotate(w, w.dev, secret.id, { syncMappingIds: [] }, w.rotator);
    await run();
    expect(await rotation(w, w.dev, alone.id)).toMatchObject({ status: 'SUCCEEDED', targets: [] });
    expect(await h.db.integrationSyncJob.count()).toBe(0);
    expect(remote('PAYMENT_API_KEY')).toBeUndefined();
  });
});

describe('expiry warnings', () => {
  it('warns once per threshold and once when the date passes', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 20 * DAY);
    const owner = await userId(w.viewer);
    await putPolicy(w, w.dev, secret.id, {
      expiresAt: expiresAt.toISOString(),
      ownerUserId: owner,
    });
    const unknown = await seed(w, w.dev, 'NO_DATE_KEY');
    await putPolicy(w, w.dev, unknown.id, {});

    const pass = async (at: Date) => {
      await worker.tick(at);
      await worker.tick(at);
      await worker.settled();
    };
    await pass(now);
    let raised = await alerts(w, '?type=credential.expiring');
    expect(raised.total).toBe(1);
    expect(raised.items[0]).toMatchObject({
      severity: 'LOW',
      secretId: secret.id,
      detail: { secretKey: 'PAYMENT_API_KEY', daysLeft: 20 },
    });
    const warned = (await notices(w.viewer)).filter((n) => n.type === 'credential.expiring');
    expect(warned).toHaveLength(1);

    await pass(new Date(now.getTime() + 8 * DAY));
    raised = await alerts(w, '?type=credential.expiring');
    expect(raised.total).toBe(2);
    expect(raised.items.map((a) => a.detail.daysLeft).sort()).toEqual([12, 20]);

    await pass(new Date(now.getTime() + 14 * DAY));
    raised = await alerts(w, '?type=credential.expiring&severity=MEDIUM');
    expect(raised.total).toBe(1);

    await pass(new Date(now.getTime() + 21 * DAY));
    await pass(new Date(now.getTime() + 22 * DAY));
    expect((await alerts(w, '?type=credential.expired')).total).toBe(1);
    expect((await notices(w.viewer)).filter((n) => n.type === 'credential.expired')).toHaveLength(
      1,
    );
    // The credential with no recorded date never produced a warning.
    expect(
      (await alerts(w)).items
        .filter((a) => a.type.startsWith('credential.'))
        .every((a) => a.secretId === secret.id),
    ).toBe(true);

    // A new date starts the thresholds again.
    await putPolicy(w, w.dev, secret.id, {
      expiresAt: new Date(now.getTime() + 25 * DAY).toISOString(),
      ownerUserId: owner,
    });
    await pass(now);
    expect((await alerts(w, '?type=credential.expiring')).total).toBe(4);
  });

  it('verifies only what a provider can check', async () => {
    const w = await world();
    const manual = await seed(w, w.dev, 'MANUAL_KEY');
    await putPolicy(w, w.dev, manual.id, {});
    const verify = (id: string, user: TestUser = w.lead) =>
      api.call(user, 'post', `${policyPath(w, w.dev, id)}/verify`);
    expect(await api.ok(verify(manual.id), 200, verificationResultSchema)).toMatchObject({
      status: 'UNVERIFIABLE',
    });

    const auto = await seed(w, w.dev, 'MANAGED_KEY');
    await putPolicy(w, w.dev, auto.id, managed());
    // The stored value was never issued by this provider.
    expect(await api.ok(verify(auto.id), 200, verificationResultSchema)).toMatchObject({
      status: 'INVALID',
    });
    await rotate(w, w.dev, auto.id);
    await run();
    expect(await api.ok(verify(auto.id), 200, verificationResultSchema)).toMatchObject({
      status: 'VALID',
    });
    expect((await verify(auto.id, w.viewer)).status).toBe(403);
    expect(await auditOf('lifecycle.credential_verified')).toHaveLength(3);
  });
});

describe('security monitoring', () => {
  const DENIALS = '?type=access.repeated_denials';
  const rule = (w: World, key: string, body: object, user: TestUser = w.owner) =>
    api.call(user, 'put', `${w.security}/rules/${key}`, body);

  it('raises one signal per window when a threshold is crossed, and none below it', async () => {
    const w = await world();
    const quiet = await world('quiet');
    const secret = await seed(w, w.dev);
    await putPolicy(w, w.dev, secret.id, managed());
    await api.ok(
      rule(w, 'access.repeated_denials', {
        enabled: true,
        threshold: 4,
        windowMinutes: 30,
        severity: 'HIGH',
      }),
      200,
      detectionRuleListSchema,
    );
    const denied = () => requestRotation(w, w.dev, secret.id, {}, w.viewer);
    for (let i = 0; i < 3; i += 1) await denied();
    await worker.tick();
    expect((await alerts(w, DENIALS)).total).toBe(0);

    await denied();
    await denied();
    await worker.tick();
    await worker.tick();
    const raised = await alerts(w, DENIALS);
    expect(raised.total).toBe(1);
    const [alert] = raised.items;
    expect(alert).toMatchObject({
      type: 'access.repeated_denials',
      kind: 'SIGNAL',
      severity: 'HIGH',
      status: 'OPEN',
      detail: { count: 5, threshold: 4, windowMinutes: 30 },
    });
    expect(alert?.subject?.email).toBe(w.viewer.email);
    // Nothing was done to the person: a count is a reason to look.
    expect((await api.call(w.viewer, 'get', policyPath(w, w.dev, secret.id))).status).toBe(200);
    expect((await alerts(quiet, DENIALS)).total).toBe(0);

    await api.ok(
      rule(w, 'access.repeated_denials', {
        enabled: false,
        threshold: 1,
        windowMinutes: 30,
        severity: 'HIGH',
      }),
      200,
    );
    await h.db.securityAlert.deleteMany();
    await denied();
    await worker.tick();
    expect((await alerts(w, DENIALS)).total).toBe(0);
  });

  it('lets alert managers acknowledge, assign and resolve, and nobody else', async () => {
    const w = await world();
    const other = await world('rival');
    const secret = await seed(w, w.dev);
    await putPolicy(w, w.dev, secret.id, managed({ failAt: 'create', failWith: 'permanent' }));
    await rotate(w, w.dev, secret.id);
    await run();
    const [alert] = (await alerts(w, '?type=rotation.failed')).items;
    if (!alert) throw new Error('expected an alert');
    expect(alert.can.manage).toBe(true);
    const path = `${w.security}/alerts/${alert.id}`;

    expect((await api.call(w.viewer, 'get', `${w.security}/alerts`)).status).toBe(403);
    expect((await api.call(w.lead, 'patch', path, { status: 'RESOLVED' })).status).toBe(403);
    expect((await api.call(other.owner, 'get', path)).status).toBe(404);
    expect(
      (
        await api.call(other.owner, 'patch', `${other.security}/alerts/${alert.id}`, {
          status: 'RESOLVED',
        })
      ).status,
    ).toBe(404);
    expect(
      await api.fails(
        rule(w, 'access.large_exports', {
          enabled: true,
          threshold: 0,
          windowMinutes: 5,
          severity: 'LOW',
        }),
        400,
      ),
    ).toBe('BAD_REQUEST');

    expect(
      await api.ok(
        api.call(w.owner, 'patch', path, { status: 'ACKNOWLEDGED' }),
        200,
        securityAlertSchema,
      ),
    ).toMatchObject({ status: 'ACKNOWLEDGED' });
    expect(
      await api.fails(
        api.call(w.owner, 'patch', path, { assigneeMembershipId: other.leadMembership }),
        422,
      ),
    ).toBe('ALERT_ASSIGNEE_INVALID');
    const assigned = await api.ok(
      api.call(w.owner, 'patch', path, { assigneeMembershipId: w.leadMembership }),
      200,
      securityAlertSchema,
    );
    expect(assigned.assignee?.email).toBe(w.lead.email);
    expect((await notices(w.lead)).some((n) => n.type === 'security.alert_assigned')).toBe(true);
    expect(
      await api.ok(
        api.call(w.owner, 'patch', path, { status: 'RESOLVED' }),
        200,
        securityAlertSchema,
      ),
    ).toMatchObject({ status: 'RESOLVED' });
    expect(await api.fails(api.call(w.owner, 'patch', path, { status: 'RESOLVED' }), 409)).toBe(
      'ALERT_ALREADY_RESOLVED',
    );
    expect(await auditOf('security_alert.updated')).toHaveLength(3);

    const summary = await api.ok(
      api.call(w.owner, 'get', `${w.security}/summary`),
      200,
      securitySummarySchema,
    );
    expect(summary.alerts).toMatchObject({ open: 0, resolved: 1 });
    expect(summary.rotationFailures.reduce((sum, d) => sum + d.count, 0)).toBe(1);
    const elsewhere = await api.ok(
      api.call(other.owner, 'get', `${other.security}/summary`),
      200,
      securitySummarySchema,
    );
    expect(elsewhere.rotationFailures.reduce((sum, d) => sum + d.count, 0)).toBe(0);
  });

  it('announces an alert nobody looked at once more, to the people who manage alerts', async () => {
    const w = await world();
    const secret = await seed(w, w.dev);
    await putPolicy(w, w.dev, secret.id, managed({ failAt: 'create', failWith: 'permanent' }));
    await rotate(w, w.dev, secret.id);
    await run();
    const later = new Date(Date.now() + 25 * HOUR);
    await worker.tick(later);
    await worker.tick(later);
    const [alert] = (await alerts(w, '?type=rotation.failed')).items;
    expect(alert?.escalatedAt).not.toBeNull();
    expect(
      (await notices(w.owner)).filter((n) => n.type === 'security.alert_escalated'),
    ).toHaveLength(1);
  });
});
