import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEnvVaultClient } from './client.js';
import { EnvVaultAbortError, EnvVaultApiError } from './errors.js';
import { EnvVaultMachineClient } from './machine.js';
import { machineClientFromEnvironment } from './node.js';
import { collect, paginate, paginateBefore, paginateCursor } from './pagination.js';

const BASE = 'http://localhost:4000';
const CREDENTIAL = `evv_sk_${'A'.repeat(16)}_${'b'.repeat(43)}`;
const posixOnly = process.platform === 'win32' ? it.skip : it;

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const health = {
  status: 'ok',
  service: 'envvault-api',
  version: '0.0.0',
  uptimeSeconds: 1,
  timestamp: '2026-01-01T00:00:00.000Z',
};
const rateLimited = (seconds: string) =>
  json(
    429,
    { error: { statusCode: 429, code: 'TOO_MANY_REQUESTS', message: 'Slow down' } },
    { 'retry-after': seconds, 'x-request-id': 'req-429' },
  );

describe('cancellation', () => {
  it('stops a request when the caller aborts', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    );
    const controller = new AbortController();
    const client = createEnvVaultClient({ baseUrl: BASE, fetch }).withSignal(controller.signal);
    const pending = client.health();
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(EnvVaultAbortError);
  });

  it('does not send anything once aborted', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const controller = new AbortController();
    controller.abort();
    await expect(
      createEnvVaultClient({ baseUrl: BASE, fetch, signal: controller.signal }).health(),
    ).rejects.toBeInstanceOf(EnvVaultAbortError);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('rate limits', () => {
  it('reports Retry-After and the request id from headers', async () => {
    const client = createEnvVaultClient({
      baseUrl: BASE,
      fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValue(rateLimited('7')),
    });
    const error = (await client.health().catch((e: unknown) => e)) as EnvVaultApiError;
    expect(error).toBeInstanceOf(EnvVaultApiError);
    expect(error.isRateLimited).toBe(true);
    expect(error.retryAfterSeconds).toBe(7);
    expect(error.requestId).toBe('req-429');
  });

  it('waits and retries reads only when asked to', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(rateLimited('0'))
      .mockResolvedValueOnce(json(200, health));
    const client = createEnvVaultClient({ baseUrl: BASE, fetch, rateLimitRetries: 1 });
    await expect(client.health()).resolves.toMatchObject({ status: 'ok' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('never repeats a write without an idempotency key, and never waits too long', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(rateLimited('0'));
    const client = createEnvVaultClient({
      baseUrl: BASE,
      fetch,
      rateLimitRetries: 3,
      getAccessToken: () => Promise.resolve('t'),
    });
    await expect(client.createWorkspace({ name: 'x' })).rejects.toBeInstanceOf(EnvVaultApiError);
    expect(fetch).toHaveBeenCalledTimes(1);

    const slow = vi.fn<typeof globalThis.fetch>().mockResolvedValue(rateLimited('120'));
    await expect(
      createEnvVaultClient({ baseUrl: BASE, fetch: slow, rateLimitRetries: 3 }).health(),
    ).rejects.toMatchObject({ retryAfterSeconds: 120 });
    expect(slow).toHaveBeenCalledTimes(1);
  });
});

describe('pagination', () => {
  it('walks page numbers until the total is reached', async () => {
    const pages = vi.fn((page: number) =>
      Promise.resolve({
        items: page < 3 ? [page * 10, page * 10 + 1] : [30],
        page,
        pageSize: 2,
        total: 5,
      }),
    );
    expect(await collect(paginate(pages))).toEqual([10, 11, 20, 21, 30]);
    expect(pages).toHaveBeenCalledTimes(3);
  });

  it('follows cursors and before markers, and stops on limits', async () => {
    const cursor = (c: string | undefined) =>
      Promise.resolve(
        c === undefined ? { items: ['a'], nextCursor: 'next' } : { items: ['b'], nextCursor: null },
      );
    expect(await collect(paginateCursor(cursor))).toEqual(['a', 'b']);
    const before = (b: number | undefined) =>
      Promise.resolve(
        b === undefined ? { items: [3, 2], nextBefore: 2 } : { items: [1], nextBefore: null },
      );
    expect(await collect(paginateBefore(before))).toEqual([3, 2, 1]);
    const endless = () => Promise.resolve({ items: [1], nextCursor: 'again' });
    expect(await collect(paginateCursor(endless, { maxPages: 4 }))).toHaveLength(4);
    expect(await collect(paginateCursor(endless), 2)).toEqual([1, 1]);
  });
});

const token = (n: number, expiresInMs = 900_000) => ({
  accessToken: `evv_mt_${String(n).repeat(43).slice(0, 43)}`,
  tokenType: 'Bearer',
  expiresIn: Math.round(expiresInMs / 1000),
  expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
  scopes: ['environment:read', 'secret:runtime'],
  environmentIds: [],
  identity: {
    id: '0b6f1f54-8a52-4a43-9a4a-1c7a7d4f0c01',
    name: 'ci',
    workspaceId: '0b6f1f54-8a52-4a43-9a4a-1c7a7d4f0c02',
    projectId: '0b6f1f54-8a52-4a43-9a4a-1c7a7d4f0c03',
  },
  credential: {
    id: '0b6f1f54-8a52-4a43-9a4a-1c7a7d4f0c04',
    name: 'ci',
    expiresAt: '2030-01-01T00:00:00.000Z',
  },
});
const environment = {
  id: '0b6f1f54-8a52-4a43-9a4a-1c7a7d4f0c05',
  name: 'Staging',
  slug: 'staging',
  kind: 'STAGING',
  isProtected: false,
  status: 'ACTIVE',
  permissions: ['environment:read', 'secret:runtime'],
};
const runtime = {
  environmentId: environment.id,
  values: [{ key: 'API_URL', value: 'synthetic', source: 'local' }],
  missingRequired: [],
  withheldInherited: 0,
  issuedAt: '2026-01-01T00:00:00.000Z',
};

/** A fake machine API: counts exchanges and can reject the first use of a token. */
function machineApi(options: { rejectFirstUse?: boolean; expiresInMs?: number } = {}) {
  let exchanges = 0;
  let rejected = !options.rejectFirstUse;
  const authorizations: string[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>((input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    authorizations.push(auth);
    if (url.endsWith('/machine/token')) {
      exchanges++;
      return Promise.resolve(json(200, token(exchanges, options.expiresInMs)));
    }
    if (!rejected) {
      rejected = true;
      return Promise.resolve(
        json(401, { error: { statusCode: 401, code: 'TOKEN_REVOKED', message: 'revoked' } }),
      );
    }
    if (url.endsWith('/machine/environments'))
      return Promise.resolve(json(200, { items: [environment] }));
    if (url.endsWith('/runtime')) return Promise.resolve(json(200, runtime));
    if (url.endsWith('/machine/token/revoke'))
      return Promise.resolve(new Response(null, { status: 204 }));
    return Promise.resolve(
      json(404, { error: { statusCode: 404, code: 'NOT_FOUND', message: 'x' } }),
    );
  });
  return { fetch, authorizations, exchanges: () => exchanges };
}

describe('machine client', () => {
  it('exchanges once for concurrent calls and reuses the token', async () => {
    const api = machineApi();
    const client = new EnvVaultMachineClient({
      baseUrl: BASE,
      credential: CREDENTIAL,
      fetch: api.fetch,
    });
    await Promise.all([client.environments(), client.environments(), client.environments()]);
    await client.runtimeValues('staging');
    expect(api.exchanges()).toBe(1);
    // The credential is sent to the exchange only.
    expect(api.authorizations.filter((a) => a.includes('evv_sk_'))).toHaveLength(1);
  });

  it('renews a token that is about to expire', async () => {
    const api = machineApi({ expiresInMs: 30_000 });
    const client = new EnvVaultMachineClient({
      baseUrl: BASE,
      credential: CREDENTIAL,
      fetch: api.fetch,
    });
    await client.environments();
    await client.environments();
    expect(api.exchanges()).toBe(2);
  });

  it('exchanges again once when the server rejects the token', async () => {
    const api = machineApi({ rejectFirstUse: true });
    const client = new EnvVaultMachineClient({
      baseUrl: BASE,
      credential: CREDENTIAL,
      fetch: api.fetch,
    });
    await expect(client.runtimeValues('Staging')).resolves.toEqual({ API_URL: 'synthetic' });
    expect(api.exchanges()).toBe(2);
  });

  it('never exposes the credential or tokens when logged or serialized', async () => {
    const api = machineApi();
    const client = new EnvVaultMachineClient({
      baseUrl: BASE,
      credential: CREDENTIAL,
      fetch: api.fetch,
    });
    await client.environments();
    const shown = `${JSON.stringify(client)} ${inspect(client)} ${String(Object.keys(client))}`;
    expect(shown).not.toContain('evv_sk_');
    expect(shown).not.toContain('evv_mt_');
    await client.close();
    expect(api.fetch.mock.calls.at(-1)?.[0]).toBe(`${BASE}/api/v1/machine/token/revoke`);
  });

  it('refuses an unknown environment without calling runtime', async () => {
    const api = machineApi();
    const client = new EnvVaultMachineClient({
      baseUrl: BASE,
      credential: CREDENTIAL,
      fetch: api.fetch,
    });
    await expect(client.runtime('production')).rejects.toMatchObject({ statusCode: 404 });
    expect(api.fetch.mock.calls.some(([url]) => (url as string).endsWith('/runtime'))).toBe(false);
  });
});

describe('machine client from the environment', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'envvault-sdk-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('requires an API address and a credential, without echoing bad values', () => {
    expect(() => machineClientFromEnvironment({})).toThrow(/ENVVAULT_API_URL/);
    expect(() => machineClientFromEnvironment({ ENVVAULT_API_URL: BASE })).toThrow(
      /ENVVAULT_SERVICE_CREDENTIAL/,
    );
    const error = (() => {
      try {
        machineClientFromEnvironment({
          ENVVAULT_API_URL: BASE,
          ENVVAULT_SERVICE_CREDENTIAL: 'ghp_synthetic',
        });
      } catch (e) {
        return e as Error;
      }
      return null;
    })();
    expect(error?.message).not.toContain('ghp_synthetic');
  });

  posixOnly('reads a credential file only its owner can read', async () => {
    const path = join(dir, 'credential');
    await writeFile(path, CREDENTIAL, { mode: 0o644 });
    await chmod(path, 0o644);
    const api = machineApi();
    const client = machineClientFromEnvironment(
      { ENVVAULT_API_URL: BASE, ENVVAULT_SERVICE_CREDENTIAL_FILE: path },
      { fetch: api.fetch },
    );
    await expect(client.environments()).rejects.toThrow(/other users/);
    await chmod(path, 0o600);
    await expect(client.environments()).resolves.toHaveLength(1);
  });
});

describe('machine client with GitHub OIDC', () => {
  function oidcApi(responses: Response[] = []) {
    const exchanges: { authorization: string; body: unknown }[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/machine/oidc/token')) {
        exchanges.push({
          authorization: new Headers(init?.headers).get('authorization') ?? '',
          body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}'),
        });
        return Promise.resolve(responses.shift() ?? json(200, token(exchanges.length)));
      }
      if (url.endsWith('/machine/environments'))
        return Promise.resolve(json(200, { items: [environment] }));
      if (url.endsWith('/runtime')) return Promise.resolve(json(200, runtime));
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    return { fetch, exchanges };
  }

  it('asks for a fresh identity token for every exchange and sends the binding hints', async () => {
    const api = oidcApi([json(200, token(1, 30_000)), json(200, token(2))]);
    let issued = 0;
    const client = new EnvVaultMachineClient({
      baseUrl: BASE,
      fetch: api.fetch,
      oidcToken: () => Promise.resolve(`header.payload-${String(++issued)}.signature`),
      oidc: { projectId: '0b6f1f54-8a52-4a43-9a4a-1c7a7d4f0c03' },
      environmentIds: [environment.id],
    });
    await client.environments();
    await client.runtimeValues('staging');
    expect(api.exchanges.map((e) => e.authorization)).toEqual([
      'Bearer header.payload-1.signature',
      'Bearer header.payload-2.signature',
    ]);
    expect(api.exchanges[0]?.body).toEqual({
      projectId: '0b6f1f54-8a52-4a43-9a4a-1c7a7d4f0c03',
      environmentIds: [environment.id],
    });
  });

  it('never repeats an exchange with the same identity token, even with retries on', async () => {
    const api = oidcApi([
      json(503, { error: { statusCode: 503, code: 'SERVICE_UNAVAILABLE', message: 'x' } }),
    ]);
    const client = new EnvVaultMachineClient({
      baseUrl: BASE,
      fetch: api.fetch,
      retries: 3,
      oidcToken: () => Promise.resolve('header.payload.signature'),
    });
    await expect(client.environments()).rejects.toBeInstanceOf(EnvVaultApiError);
    expect(api.exchanges).toHaveLength(1);
    expect(inspect(client)).not.toContain('payload');
  });

  it('needs exactly one way to authenticate', () => {
    expect(() => new EnvVaultMachineClient({ baseUrl: BASE })).toThrow(/either/);
    expect(
      () =>
        new EnvVaultMachineClient({
          baseUrl: BASE,
          credential: CREDENTIAL,
          oidcToken: () => Promise.resolve('x.y.z'),
        }),
    ).toThrow(/either/);
  });
});

describe('trust binding management', () => {
  it('uses the project scoped binding routes', async () => {
    const urls: string[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>((input, init) => {
      urls.push(`${init?.method ?? 'GET'} ${input as string}`);
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const client = createEnvVaultClient({
      baseUrl: BASE,
      fetch,
      getAccessToken: () => Promise.resolve('person-token'),
    });
    await client.deleteOidcTrustBinding('w 1', 'p', 'b/1');
    expect(urls).toEqual([
      `DELETE ${BASE}/api/v1/workspaces/w%201/projects/p/oidc-trust-bindings/b%2F1`,
    ]);
  });
});

describe('integration automation', () => {
  const WS = '01a00000-0000-7000-8000-000000000001';
  const PROJECT = '01a00000-0000-7000-8000-000000000002';
  const JOB = '01a00000-0000-7000-8000-000000000003';
  const job = {
    id: JOB,
    integrationId: WS,
    mappingId: null,
    environmentId: PROJECT,
    status: 'DEAD_LETTERED',
    trigger: 'SCHEDULED',
    reason: null,
    rule: null,
    retryOfJobId: null,
    attempt: 5,
    maxAttempts: 5,
    scheduledAt: '2026-01-01T00:00:00.000Z',
    cancelRequested: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    errorCode: 'PROVIDER_UNAVAILABLE',
    errorMessage: null,
    retryAfterSeconds: null,
    counts: {},
    items: [],
    requestedBy: null,
    redeployRequired: false,
  };

  it('reads jobs with filters and retries through the job route', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>((url) =>
      Promise.resolve(
        (url as string).includes('/retry')
          ? json(202, job)
          : json(200, { items: [job], page: 1, pageSize: 20, total: 1 }),
      ),
    );
    const client = createEnvVaultClient({
      baseUrl: BASE,
      fetch,
      getAccessToken: () => Promise.resolve('token'),
    });
    const page = await client.listSyncJobs(WS, PROJECT, { status: 'DEAD_LETTERED', pageSize: 20 });
    expect(page.items[0]?.status).toBe('DEAD_LETTERED');
    expect(fetch.mock.calls[0]?.[0]).toContain('status=DEAD_LETTERED');
    await client.retrySyncJob(WS, PROJECT, JOB);
    expect(fetch.mock.calls[1]?.[0]).toContain(`/integrations/jobs/${JOB}/retry`);
    expect(fetch.mock.calls[1]?.[1]?.method).toBe('POST');
  });

  it('never repeats a job creation on its own', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(rateLimited('0')));
    const client = createEnvVaultClient({
      baseUrl: BASE,
      fetch,
      getAccessToken: () => Promise.resolve('token'),
    });
    await expect(
      client.createSyncJob(WS, PROJECT, JOB, JOB, { planHash: 'a'.repeat(64) }),
    ).rejects.toBeInstanceOf(EnvVaultApiError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reads notifications and marks them read', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>((_url, init) =>
      Promise.resolve(
        init?.method === 'POST'
          ? json(204, undefined)
          : json(200, { items: [], page: 1, pageSize: 20, total: 0, unread: 0 }),
      ),
    );
    const client = createEnvVaultClient({
      baseUrl: BASE,
      fetch,
      getAccessToken: () => Promise.resolve('token'),
    });
    expect((await client.notifications({ unreadOnly: true })).unread).toBe(0);
    expect(fetch.mock.calls[0]?.[0]).toContain('unreadOnly=true');
    await client.markAllNotificationsRead();
    expect(fetch.mock.calls[1]?.[0]).toContain('/notifications/read-all');
  });
});

describe('collaboration routes', () => {
  const ID = '0197a000-0000-7000-8000-000000000001';
  const TOKEN = `evs_${'A'.repeat(43)}`;
  const retrieved = {
    shareId: ID,
    key: 'API_KEY',
    type: 'SECRET',
    version: 1,
    value: 'synthetic-share-value',
    remainingRetrievals: 0,
    expiresAt: '2026-01-01T00:00:00.000Z',
  };

  function recording(body: unknown) {
    const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(json(200, body)));
    const client = createEnvVaultClient({
      baseUrl: BASE,
      fetch,
      getAccessToken: () => Promise.resolve('token'),
    });
    const sent = (index: number) => {
      const [url, init] = fetch.mock.calls[index] ?? [];
      const headers = (init?.headers ?? {}) as Record<string, string>;
      return {
        url: typeof url === 'string' ? url : '',
        method: init?.method,
        authorization: headers.authorization,
      };
    };
    return { client, fetch, sent };
  }

  it('sends share link calls without credentials unless asked to', async () => {
    const { client, sent } = recording(retrieved);
    await client.retrieveShareLink(TOKEN);
    await client.retrieveShareLink(TOKEN, { authenticated: true });
    expect(sent(0)).toMatchObject({ method: 'POST', authorization: undefined });
    expect(sent(0).url).toMatch(/\/share-links\/retrieve$/);
    expect(sent(1).authorization).toBe('Bearer token');
    expect(sent(1).url).toMatch(/\/share-links\/retrieve-authenticated$/);
  });

  it('never repeats a retrieval that uses up a share', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.reject(new TypeError('offline')));
    const client = createEnvVaultClient({
      baseUrl: BASE,
      fetch,
      retries: 3,
      getAccessToken: () => Promise.resolve('token'),
    });
    await expect(client.retrieveReceivedShare(ID)).rejects.toBeDefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('addresses the inbox, temporary access and comment routes', async () => {
    const { client, sent } = recording({ items: [], page: 1, pageSize: 20, total: 0 });
    await client.temporaryAccess(ID, { page: 2 });
    await client.secretShares(ID, ID, ID);
    await client.changeRequests(ID, ID, { view: 'requested', q: 'rotate' });
    expect(sent(0).url).toContain(`/workspaces/${ID}/temporary-access?page=2`);
    expect(sent(1).url).toContain(`/environments/${ID}/shares`);
    expect(sent(2).url).toContain(`/projects/${ID}/change-requests?view=requested&q=rotate`);
  });

  it('rejects a response that does not match the contract', async () => {
    const { client } = recording({ ...retrieved, value: 7 });
    await expect(client.retrieveReceivedShare(ID)).rejects.toBeDefined();
  });
});

describe('credential lifecycle routes', () => {
  const ID = '0197a000-0000-7000-8000-000000000001';
  const OTHER = '0197a000-0000-7000-8000-000000000002';
  const page = { items: [], page: 1, pageSize: 20, total: 0 };

  function recording(body: unknown) {
    const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(json(200, body)));
    const client = createEnvVaultClient({
      baseUrl: BASE,
      fetch,
      getAccessToken: () => Promise.resolve('token'),
    });
    const sent = (index: number) => {
      const [url, init] = fetch.mock.calls[index] ?? [];
      return {
        url: typeof url === 'string' ? url : '',
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : undefined,
      };
    };
    return { client, sent };
  }

  it('addresses workspace key change requests and never gets a credential back', async () => {
    const credential = 'synthetic-vault-secret-id-21c8';
    const request = {
      id: ID,
      kind: 'WORKSPACE_KEY_CHANGE',
      status: 'PENDING_REVIEW',
      title: 'Change the workspace key to VAULT_TRANSIT',
      description: 'Move to our own key',
      revision: 1,
      proposalDigest: 'a'.repeat(64),
      workspaceId: ID,
      project: null,
      environment: null,
      requestedBy: { id: ID, email: 'owner@example.test', displayName: null },
      requiredApprovals: 0,
      approvals: 0,
      keyChange: { provider: 'VAULT_TRANSIT', settings: { keyName: 'envvault' } },
      executeAfter: '2026-01-02T00:00:00.000Z',
      decisions: [],
      appliedBy: null,
      outcome: null,
      expiresAt: '2026-01-08T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      submittedAt: '2026-01-01T00:00:00.000Z',
      appliedAt: null,
      closedAt: null,
      viewer: { isRequester: true, hasDecided: false, canReview: false, canCancel: true },
    };
    const { client, sent } = recording(request);
    const created = await client.proposeWorkspaceKeyChange(ID, {
      provider: 'VAULT_TRANSIT',
      settings: { keyName: 'envvault', secretId: credential },
      reason: 'Move to our own key',
    });
    expect(created).toMatchObject({ project: null, environment: null, requiredApprovals: 0 });
    expect(JSON.stringify(created)).not.toContain(credential);
    expect(sent(0)).toMatchObject({ method: 'POST' });
    expect(sent(0).url).toMatch(new RegExp(`/workspaces/${ID}/change-requests$`));
    expect(sent(0).body).toContain(credential);

    const stamp = { revision: 1, proposalDigest: 'a'.repeat(64) };
    await client.workspaceChangeRequest(ID, OTHER);
    await client.approveWorkspaceChangeRequest(ID, OTHER, stamp);
    await client.rejectWorkspaceChangeRequest(ID, OTHER, stamp);
    await client.cancelWorkspaceChangeRequest(ID, OTHER);
    expect([1, 2, 3, 4].map((i) => sent(i).url.split('/change-requests/')[1])).toEqual([
      OTHER,
      `${OTHER}/approve`,
      `${OTHER}/reject`,
      `${OTHER}/cancel`,
    ]);
    expect(sent(4).body).toBeUndefined();
  });

  it('addresses the workspace encryption routes and gets a category back from a check', async () => {
    const credential = 'synthetic-vault-secret-id-90f3';
    const { client, sent } = recording({ ok: false, reason: 'ACCESS_DENIED', message: 'Refused.' });
    const result = await client.checkKeyProvider(ID, {
      provider: 'VAULT_TRANSIT',
      settings: {
        address: 'https://vault.customer.example.test',
        keyName: 'k',
        secretId: credential,
      },
    });
    expect(result).toEqual({ ok: false, reason: 'ACCESS_DENIED', message: 'Refused.' });
    expect(sent(0).url).toMatch(new RegExp(`/workspaces/${ID}/encryption/check$`));
    expect(sent(0).body).toContain(credential);

    const rotated = recording({ activeKeyVersion: 2, rewrapped: 3, remaining: 0 });
    expect(await rotated.client.rotateWorkspaceKey(ID)).toEqual({
      activeKeyVersion: 2,
      rewrapped: 3,
      remaining: 0,
    });
    expect(rotated.sent(0)).toMatchObject({ method: 'POST' });
    expect(rotated.sent(0).url).toMatch(/\/encryption\/rotate$/);

    const providers = recording({ items: [] });
    await providers.client.workspaceKeyProviders(ID);
    expect(providers.sent(0).url).toMatch(/\/encryption\/providers$/);
  });

  it('lists workspace key change requests with paging', async () => {
    const { client, sent } = recording(page);
    await client.workspaceChangeRequests(ID, { page: 2, pageSize: 10 });
    expect(sent(0).url).toContain(`/workspaces/${ID}/change-requests?page=2&pageSize=10`);
  });

  it('addresses the lifecycle, rotation and security lists', async () => {
    const { client, sent } = recording(page);
    await client.lifecycle(ID, { status: 'EXPIRING_SOON', managedOnly: 'false' });
    await client.environmentLifecycle(ID, ID, OTHER);
    await client.rotations(ID, ID, OTHER, { status: 'FAILED' });
    await client.secretRotations(ID, ID, OTHER, ID);
    await client.securityAlerts(ID, { severity: 'HIGH', assignedToMe: 'true' });
    expect(sent(0).url).toContain(
      `/workspaces/${ID}/lifecycle?status=EXPIRING_SOON&managedOnly=false`,
    );
    expect(sent(1).url).toMatch(new RegExp(`/environments/${OTHER}/lifecycle$`));
    expect(sent(2).url).toContain(`/environments/${OTHER}/rotations?status=FAILED`);
    expect(sent(3).url).toMatch(new RegExp(`/secrets/${ID}/rotations$`));
    expect(sent(4).url).toContain(`/workspaces/${ID}/security/alerts?severity=HIGH`);
  });

  it('sends a manual replacement inward and gets no value back', async () => {
    const rotation = {
      id: ID,
      secret: { id: ID, key: 'API_KEY' },
      environment: { id: OTHER, name: 'Development', isProtected: false },
      project: { id: ID, name: 'Backend' },
      status: 'QUEUED',
      step: 'AUTHORIZE',
      trigger: 'MANUAL',
      mode: 'MANUAL',
      provider: null,
      reason: null,
      requestedBy: null,
      changeRequestId: null,
      retryOfId: null,
      attempt: 0,
      maxAttempts: 5,
      previousVersion: 1,
      newVersion: null,
      validation: null,
      external: {
        created: false,
        activated: false,
        previousRevoked: false,
        replacementRevoked: false,
        uncertainStep: null,
      },
      targets: [],
      errorCode: null,
      errorMessage: null,
      scheduledAt: '2026-01-01T00:00:00.000Z',
      waitingFor: null,
      startedAt: null,
      finishedAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      can: { cancel: true, retry: false },
    };
    const { client, sent } = recording(rotation);
    const created = await client.requestRotation(ID, ID, OTHER, ID, {
      value: 'synthetic-sdk-replacement',
    });
    await client.retryRotation(ID, ID, OTHER, ID, { acknowledgeExternalState: true });
    expect(sent(0)).toMatchObject({ method: 'POST' });
    expect(sent(0).url).toMatch(new RegExp(`/secrets/${ID}/rotations$`));
    expect(sent(0).body).toContain('synthetic-sdk-replacement');
    expect(JSON.stringify(created)).not.toContain('synthetic-sdk-replacement');
    expect(sent(1).url).toMatch(new RegExp(`/rotations/${ID}/retry$`));
    expect(sent(1).body).toBe('{"acknowledgeExternalState":true}');
  });

  it('updates alerts and detection rules with the right verbs', async () => {
    const { client, sent } = recording({ items: [] });
    await client.updateDetectionRule(ID, 'access.repeated_denials', {
      enabled: true,
      threshold: 20,
      windowMinutes: 15,
      severity: 'MEDIUM',
    });
    await client.detectionRules(ID);
    expect(sent(0)).toMatchObject({ method: 'PUT' });
    expect(sent(0).url).toMatch(/\/security\/rules\/access\.repeated_denials$/);
    expect(sent(1).url).toMatch(/\/security\/rules$/);
    await expect(client.updateSecurityAlert(ID, ID, { status: 'RESOLVED' })).rejects.toBeDefined();
  });
});
