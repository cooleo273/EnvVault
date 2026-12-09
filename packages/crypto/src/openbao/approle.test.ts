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

  it('signs in again after the token is forgotten', async () => {
    let issued = 0;
    const { tokens } = source(() => granted(`token-${String((issued += 1))}`));
    await tokens.token();
    tokens.forget();
    expect(await tokens.token()).toBe('token-2');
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
    const { tokens } = source(() => {
      if (!first) return granted('later');
      first = false;
      return new Response('{"auth":{}}', { status: 200 });
    });
    await expect(tokens.token()).rejects.toBeInstanceOf(KeyProviderUnavailableError);
    expect(await tokens.token()).toBe('later');
  });
});
