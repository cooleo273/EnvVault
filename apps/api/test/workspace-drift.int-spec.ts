import { generateKeyring, LocalKeyProvider } from '@envvault/crypto';
import { truncateAllTables } from '@envvault/database/testing';
import {
  driftReportSchema,
  integrationConnectionSchema,
  integrationMappingSchema,
  syncJobSchema,
  syncPlanSchema,
  workspaceDriftSchema,
} from '@envvault/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SyncEngine } from '../src/integrations/sync-engine.service.js';
import { Harness, type TestUser } from './support/harness.js';
import { MockVercel } from './support/mock-vercel.js';
import { client } from './support/secrets-world.js';

// Synthetic values and tokens only.
const TOKEN = 'synthetic-vercel-token-fedcba9876543210';
const VALUE = 'synthetic-drift-value-7a3d';
const KEY = 'SYNTHETIC_DRIFT_KEY';

let h: Harness;
let api: ReturnType<typeof client>;
let vercel: MockVercel;

beforeAll(async () => {
  vercel = await MockVercel.start();
  h = await Harness.start(
    { VERCEL_API_URL: vercel.url, STEP_UP_RATE_LIMIT: '100', INTEGRATION_SYNC_RATE_LIMIT: '100' },
    {
      encryption: {
        status: 'ready',
        provider: new LocalKeyProvider(generateKeyring(), { nodeEnv: 'test' }),
      },
    },
  );
  api = client(h);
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

/** A Development variable and a Vercel mapping that has never been synchronised. */
async function world(label: string) {
  const w = await api.world(label);
  const lead = h.newUser(`${label}-lead`);
  await api.addToProject(w, lead, 'project-admin');
  const base = `/workspaces/${w.ws}/projects/${w.project}/integrations`;
  await api.createSecret(lead, w.secrets(w.dev), { key: KEY, value: VALUE, type: 'SECRET' });
  await api.stepUp(lead);
  const connection = await api.ok(
    api.call(lead, 'post', `${base}/vercel`, {
      name: 'Vercel Preview',
      token: TOKEN,
      teamId: 'team_a',
    }),
    201,
    integrationConnectionSchema,
  );
  await api.stepUp(lead);
  await api.ok(
    api.call(lead, 'put', `${base}/${connection.id}/vercel/project`, { projectId: 'prj_web' }),
    200,
  );
  await api.stepUp(lead);
  const mapping = await api.ok(
    api.call(lead, 'post', `${base}/${connection.id}/mappings`, {
      environmentId: w.dev,
      target: 'PREVIEW',
    }),
    201,
    integrationMappingSchema,
  );
  const path = `${base}/${connection.id}/mappings/${mapping.id}`;
  return { ...w, lead, connection, mapping, path };
}

const check = (user: TestUser, path: string) =>
  api.ok(api.call(user, 'post', `${path}/reconcile/preview`, {}), 200, driftReportSchema);
const drift = (user: TestUser, workspaceId: string) =>
  api.ok(api.call(user, 'get', `/workspaces/${workspaceId}/drift`), 200, workspaceDriftSchema);

describe('workspace drift', () => {
  it('lists nothing before a mapping has been checked', async () => {
    const w = await world('drift-unchecked');
    expect(await drift(w.lead, w.ws)).toEqual({ items: [], checked: 0 });
  });

  it('reports the stored result with names and counts, and neither a key nor a value', async () => {
    const w = await world('drift-found');
    const report = await check(w.lead, w.path);
    expect(report.status).toBe('DRIFTED');

    const before = vercel.requests.length;
    const response = await api.call(w.lead, 'get', `/workspaces/${w.ws}/drift`);
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    // Stored results only: reading them asks the provider nothing.
    expect(vercel.requests.length).toBe(before);

    const body = workspaceDriftSchema.parse(response.body);
    expect(body.checked).toBe(1);
    expect(body.items).toEqual([
      expect.objectContaining({
        mappingId: w.mapping.id,
        integrationId: w.connection.id,
        integrationName: 'Vercel Preview',
        projectId: w.project,
        environmentId: w.dev,
        isProtected: false,
        status: 'DRIFTED',
        differences: 1,
      }),
    ]);
    const text = JSON.stringify(response.body);
    expect(text).not.toContain(VALUE);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(TOKEN);
  });

  it('stops listing a mapping once a check finds no difference', async () => {
    const w = await world('drift-cleared');
    await check(w.lead, w.path);
    const plan = await api.ok(
      api.call(w.lead, 'post', `${w.path}/preview`, {}),
      200,
      syncPlanSchema,
    );
    await api.stepUp(w.lead);
    await api.ok(
      api.call(w.lead, 'post', `${w.path}/jobs`, { planHash: plan.planHash }),
      202,
      syncJobSchema,
    );
    const engine = h.app.get(SyncEngine);
    for (let id = await engine.claim('drift-worker'); id; id = await engine.claim('drift-worker')) {
      await engine.run(id, 'drift-worker');
    }
    expect((await check(w.lead, w.path)).status).toBe('NO_DRIFT_DETECTED');
    expect(await drift(w.lead, w.ws)).toEqual({ items: [], checked: 1 });
  });

  it('shows a member without the project nothing, and another workspace not found', async () => {
    const w = await world('drift-scope');
    await check(w.lead, w.path);

    const member = h.newUser('drift-scope-member');
    await api.join(w.owner, w.ws, member);
    expect(await drift(member, w.ws)).toEqual({ items: [], checked: 0 });

    const other = await api.world('drift-other');
    expect(await drift(other.owner, other.ws)).toEqual({ items: [], checked: 0 });
    const response = await api.call(other.owner, 'get', `/workspaces/${w.ws}/drift`);
    expect(response.status).toBe(404);
    expect(JSON.stringify(response.body)).not.toContain('Vercel Preview');

    expect((await h.api().get(`/api/v1/workspaces/${w.ws}/drift`)).status).toBe(401);
  });
});
