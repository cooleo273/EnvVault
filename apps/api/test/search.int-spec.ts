import { generateKeyring, LocalKeyProvider } from '@envvault/crypto';
import { truncateAllTables } from '@envvault/database/testing';
import { workspaceSearchSchema } from '@envvault/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Harness, type TestUser } from './support/harness.js';
import { client } from './support/secrets-world.js';

// Synthetic values only.
const DEV_VALUE = 'synthetic-search-dev-value-5b1e';
const PROD_VALUE = 'synthetic-search-prod-value-9c47';
const DESCRIPTION = 'synthetic-search-description-2f80';
const LIMIT = 6;

let h: Harness;
let api: ReturnType<typeof client>;

beforeAll(async () => {
  const provider = new LocalKeyProvider(generateKeyring(), { nodeEnv: 'test' });
  h = await Harness.start(
    { SEARCH_RATE_LIMIT: String(LIMIT) },
    { encryption: { status: 'ready', provider } },
  );
  api = client(h);
});
afterAll(async () => {
  await h.stop();
});
beforeEach(async () => {
  await truncateAllTables(h.db);
});

/** PAYMENT_API_KEY in Development and PAYMENT_WEBHOOK_SECRET in protected Production. */
async function world(label: string) {
  const w = await api.world(label);
  // Nobody grants themselves access, so a second person writes to Production.
  const writer = h.newUser(`${label}-writer`);
  await api.grant(
    w,
    w.prod,
    await api.addToProject(w, writer, 'project-developer'),
    'environment-writer',
  );
  const dev = await api.createSecret(w.owner, w.secrets(w.dev), {
    key: 'PAYMENT_API_KEY',
    value: DEV_VALUE,
    description: DESCRIPTION,
  });
  const prod = await api.createSecret(writer, w.secrets(w.prod), {
    key: 'PAYMENT_WEBHOOK_SECRET',
    value: PROD_VALUE,
  });
  return { ...w, devSecret: dev.id, prodSecret: prod.id };
}

const search = (user: TestUser, workspaceId: string, q: string, limit?: number) =>
  api.call(
    user,
    'get',
    `/workspaces/${workspaceId}/search?q=${encodeURIComponent(q)}${limit ? `&limit=${limit}` : ''}`,
  );

const found = async (user: TestUser, workspaceId: string, q: string) =>
  api.ok(search(user, workspaceId, q), 200, workspaceSearchSchema);

describe('workspace search', () => {
  it('finds projects, environments and variable names, and never anything but names', async () => {
    const w = await world('search-names');
    const response = await search(w.owner, w.ws, 'payment');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    // Strict schemas: a field beyond a name and its place fails here.
    const body = workspaceSearchSchema.parse(response.body);
    expect(body.secrets).toEqual([
      {
        secretId: w.devSecret,
        key: 'PAYMENT_API_KEY',
        environmentId: w.dev,
        environmentName: 'Development',
        projectId: w.project,
        projectName: 'Backend',
        isProtected: false,
      },
      {
        secretId: w.prodSecret,
        key: 'PAYMENT_WEBHOOK_SECRET',
        environmentId: w.prod,
        environmentName: 'Production',
        projectId: w.project,
        projectName: 'Backend',
        isProtected: true,
      },
    ]);
    const text = JSON.stringify(response.body);
    for (const hidden of [DEV_VALUE, PROD_VALUE, DESCRIPTION]) {
      expect(text.includes(hidden), hidden).toBe(false);
    }
    expect(Object.keys(body.secrets[0] ?? {}).sort()).toEqual(
      [
        'environmentId',
        'environmentName',
        'isProtected',
        'key',
        'projectId',
        'projectName',
        'secretId',
      ].sort(),
    );

    expect((await found(w.owner, w.ws, 'backend')).projects).toEqual([
      { projectId: w.project, name: 'Backend' },
    ]);
    expect((await found(w.owner, w.ws, 'PROD')).environments).toEqual([
      {
        environmentId: w.prod,
        name: 'Production',
        projectId: w.project,
        projectName: 'Backend',
        isProtected: true,
      },
    ]);
  });

  it('does not search values or descriptions', async () => {
    const w = await world('search-values');
    for (const q of [DEV_VALUE, PROD_VALUE.slice(0, 24), DESCRIPTION]) {
      expect(await found(w.owner, w.ws, q)).toEqual({
        projects: [],
        environments: [],
        secrets: [],
      });
    }
  });

  it('shows a workspace member nothing of a project they are not in', async () => {
    const w = await world('search-outsider');
    const outsider = h.newUser('search-outsider-member');
    await api.join(w.owner, w.ws, outsider);
    for (const q of ['payment', 'backend', 'production']) {
      expect(await found(outsider, w.ws, q)).toEqual({
        projects: [],
        environments: [],
        secrets: [],
      });
    }
  });

  it('lists a variable name only where the secret list itself would', async () => {
    const w = await world('search-access');
    const viewer = h.newUser('search-access-viewer');
    const membershipId = await api.addToProject(w, viewer, 'project-viewer');
    // The same rule decides both, so they agree in every environment.
    const agrees = async () => {
      const hits = (await found(viewer, w.ws, 'payment')).secrets.map((s) => s.environmentId);
      for (const environment of [w.dev, w.prod]) {
        const listed = (await api.call(viewer, 'get', w.secrets(environment))).status === 200;
        expect(hits.includes(environment), environment).toBe(listed);
      }
      return hits;
    };
    expect(await agrees()).toEqual([w.dev, w.prod]);

    await api.ok(
      api.call(
        w.owner,
        'post',
        `/workspaces/${w.ws}/projects/${w.project}/environments/${w.prod}/access`,
        { workspaceMembershipId: membershipId, roleKey: 'environment-reader', effect: 'DENY' },
      ),
      201,
    );
    expect((await api.call(viewer, 'get', w.secrets(w.prod))).status).not.toBe(200);
    expect(await agrees()).toEqual([w.dev]);
  });

  it('stays inside the workspace', async () => {
    const mine = await world('search-mine');
    const theirs = await world('search-theirs');
    expect((await found(mine.owner, mine.ws, 'payment')).secrets.map((s) => s.secretId)).toEqual([
      mine.devSecret,
      mine.prodSecret,
    ]);
    expect((await search(mine.owner, theirs.ws, 'payment')).status).toBe(404);
  });

  it('leaves out deleted variables and treats wildcards as text', async () => {
    const w = await world('search-deleted');
    await api.ok(
      api.call(w.owner, 'delete', `${w.secrets(w.dev)}/${w.devSecret}`, { expectedRevision: 1 }),
      204,
    );
    expect((await found(w.owner, w.ws, 'payment')).secrets.map((s) => s.secretId)).toEqual([
      w.prodSecret,
    ]);
    expect((await found(w.owner, w.ws, '%%')).secrets).toEqual([]);
    expect((await found(w.owner, w.ws, '__')).secrets).toEqual([]);
    expect((await found(w.owner, w.ws, 'T_W')).secrets.map((s) => s.key)).toEqual([
      'PAYMENT_WEBHOOK_SECRET',
    ]);
    expect((await found(w.owner, w.ws, 'TXW')).secrets).toEqual([]);
  });

  it('refuses a query that is too short, and an unknown parameter', async () => {
    const w = await world('search-input');
    expect((await search(w.owner, w.ws, 'p')).status).toBe(400);
    expect((await search(w.owner, w.ws, 'payment', 500)).status).toBe(400);
    expect(
      (await api.call(w.owner, 'get', `/workspaces/${w.ws}/search?q=payment&reveal=true`)).status,
    ).toBe(400);
    expect((await h.api().get(`/api/v1/workspaces/${w.ws}/search?q=payment`)).status).toBe(401);
  });

  it('is rate limited per person', async () => {
    const w = await world('search-limit');
    for (let i = 0; i < LIMIT; i += 1) {
      expect((await search(w.owner, w.ws, 'payment')).status).toBe(200);
    }
    const refused = await search(w.owner, w.ws, 'payment');
    expect(refused.status).toBe(429);
    expect(JSON.stringify(refused.body)).not.toContain('PAYMENT');
  });
});
