import { describe, expect, it, vi } from 'vitest';
import { KeyAccessDeniedError, KeyProviderUnavailableError } from '../errors.js';
import { AppRoleTokenSource } from './approle.js';

const SECRET = 'synthetic-approle-secret-id';

function source(respond: () => Response, clock = { now: 0 }) {
  const calls: RequestInit[] = [];
  const fetchStub = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
    calls.push(init ?? {});
    return Promise.resolve(respond());
  });
  const tokens = new AppRoleTokenSource({
    address: 'https://bao.example.test',
    roleId: 'role',
    secretId: () => Promise.resolve(SECRET),
    fetch: fetchStub,
    now: () => clock.now,
  });
  return { tokens, calls, fetchStub, clock };
}

const granted = (token: string, lease = 600) =>
  new Response(JSON.stringify({ auth: { client_token: token, lease_duration: lease } }), {
    status: 200,
  });

describe('AppRoleTokenSource', () => {
  it('signs in once and reuses the token until most of its lease is gone', async () => {
    let issued = 0;
    const { tokens, fetchStub, clock } = source(() => granted(`token-${String((issued += 1))}`));
    expect(await tokens.token()).toBe('token-1');
    clock.now = 479_000;
    expect(await tokens.token()).toBe('token-1');
    expect(fetchStub).toHaveBeenCalledTimes(1);
    clock.now = 481_000;
    expect(await tokens.token()).toBe('token-2');
  });

  it('shares one sign in between concurrent callers', async () => {
    const { tokens, fetchStub } = source(() => granted('shared'));
    expect(await Promise.all([tokens.token(), tokens.token(), tokens.token()])).toEqual([
      'shared',
      'shared',
      'shared',
    ]);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it('signs in again after an aged token is forgotten, and keeps a fresh one', async () => {
    let issued = 0;
    const { tokens, clock } = source(() => granted(`token-${String((issued += 1))}`));
    await tokens.token();
    // Refused within moments of being issued: another sign in would not help.
    expect(tokens.forget()).toBe(false);
    expect(await tokens.token()).toBe('token-1');
    clock.now += 30_001;
    expect(tokens.forget()).toBe(true);
    expect(await tokens.token()).toBe('token-2');
  });

  it('backs off after a refused sign in, doubling the wait up to five minutes', async () => {
    const { tokens, fetchStub, clock } = source(() => new Response('{}', { status: 403 }));
    const attempt = () => tokens.token().catch((e: unknown) => e);
    const waits = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000];
    let calls = 0;
    for (const wait of waits) {
      expect(await attempt()).toBeInstanceOf(KeyAccessDeniedError);
      calls += 1;
      expect(fetchStub).toHaveBeenCalledTimes(calls);
      // Every request in the wait gets the same answer without a call.
      for (let i = 0; i < 50; i += 1) await attempt();
      clock.now += wait - 1;
      expect(await attempt()).toBeInstanceOf(KeyAccessDeniedError);
      expect(fetchStub).toHaveBeenCalledTimes(calls);
      clock.now += 2;
    }
  });

  it('forgets the backoff after a sign in succeeds', async () => {
    let ok = false;
    const { tokens, fetchStub, clock } = source(() =>
      ok ? granted('fine', 1) : new Response('{}', { status: 503 }),
    );
    await expect(tokens.token()).rejects.toBeInstanceOf(KeyProviderUnavailableError);
    clock.now += 5_001;
    ok = true;
    expect(await tokens.token()).toBe('fine');
    ok = false;
    clock.now += 1_000;
    await expect(tokens.token()).rejects.toBeInstanceOf(KeyProviderUnavailableError);
    clock.now += 5_001;
    await expect(tokens.token()).rejects.toBeInstanceOf(KeyProviderUnavailableError);
    expect(fetchStub).toHaveBeenCalledTimes(4);
  });

  it('sends the role and secret ids to the login path without following redirects', async () => {
    const { tokens, calls, fetchStub } = source(() => granted('t'));
    await tokens.token();
    expect(fetchStub.mock.calls[0]?.[0]).toBe('https://bao.example.test/v1/auth/approle/login');
    expect(JSON.parse(calls[0]?.body as string)).toEqual({ role_id: 'role', secret_id: SECRET });
    expect(calls[0]).toMatchObject({ method: 'POST', redirect: 'error' });
  });

  it.each([
    [400, KeyAccessDeniedError],
    [403, KeyAccessDeniedError],
    [500, KeyProviderUnavailableError],
    [503, KeyProviderUnavailableError],
  ])(
    'maps a %i answer to its category and keeps the secret id out of the error',
    async (status, expected) => {
      const { tokens } = source(() => new Response(`{"errors":["${SECRET}"]}`, { status }));
      const error = (await tokens.token().catch((e: unknown) => e)) as Error;
      expect(error).toBeInstanceOf(expected);
      expect(`${error.message} ${JSON.stringify(error)}`).not.toContain(SECRET);
    },
  );

  it('treats an answer without a token as unavailable, and retries on the next call', async () => {
    let first = true;
    const { tokens, clock } = source(() => {
      if (!first) return granted('later');
      first = false;
      return new Response('{"auth":{}}', { status: 200 });
    });
    await expect(tokens.token()).rejects.toBeInstanceOf(KeyProviderUnavailableError);
    clock.now += 5_001;
    expect(await tokens.token()).toBe('later');
  });
});
