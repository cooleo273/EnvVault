import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  CryptoInputError,
  DecryptionError,
  KeyAccessDeniedError,
  KeyConfigurationError,
  KeyProviderUnavailableError,
} from '../errors.js';
import { encodeProviderContext, workspaceKekContext } from '../kek/context.js';
import { TransitClient, type TransitClientOptions } from './transit-client.js';

const TOKEN = 'synthetic-transit-token';
const context = encodeProviderContext(
  workspaceKekContext({ workspaceId: randomUUID(), keyId: randomUUID(), keyVersion: 1 }),
);
const plaintext = Buffer.alloc(32, 7);

function client(
  respond: () => Response | Promise<Response>,
  extra: Partial<TransitClientOptions> = {},
) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchStub = vi.fn((url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: url instanceof Request ? url.url : url.toString(), init: init ?? {} });
    return Promise.resolve(respond());
  });
  const transit = new TransitClient({
    address: 'https://bao.example.test:8200',
    mount: 'transit',
    keyName: 'envvault',
    token: () => Promise.resolve(TOKEN),
    fetch: fetchStub,
    ...extra,
  });
  return { transit, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('TransitClient', () => {
  it('sends base64 plaintext and context to the encrypt path and reads the key version', async () => {
    const { transit, calls } = client(() =>
      json(200, { data: { ciphertext: 'vault:v3:QUJDRA==' } }),
    );
    expect(await transit.encrypt(plaintext, context)).toEqual({
      ciphertext: 'vault:v3:QUJDRA==',
      keyVersion: 3,
    });
    expect(calls[0]?.url).toBe('https://bao.example.test:8200/v1/transit/encrypt/envvault');
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      plaintext: plaintext.toString('base64'),
      context: context.toString('base64'),
    });
    expect(calls[0]?.init).toMatchObject({ method: 'POST', redirect: 'error' });
  });

  it('decodes the plaintext of a decrypt answer', async () => {
    const { transit, calls } = client(() =>
      json(200, { data: { plaintext: plaintext.toString('base64') } }),
    );
    expect((await transit.decrypt('vault:v1:QUJDRA==', context)).equals(plaintext)).toBe(true);
    expect(calls[0]?.url).toMatch(/\/v1\/transit\/decrypt\/envvault$/);
  });

  it.each([
    [403, KeyAccessDeniedError],
    [404, KeyAccessDeniedError],
    [500, KeyProviderUnavailableError],
    [502, KeyProviderUnavailableError],
    // What a sealed OpenBao answers.
    [503, KeyProviderUnavailableError],
    [429, KeyProviderUnavailableError],
  ])('maps status %i to its category', async (status, expected) => {
    const { transit } = client(() => json(status, { errors: ['synthetic provider detail'] }));
    await expect(transit.encrypt(plaintext, context)).rejects.toBeInstanceOf(expected);
    await expect(transit.decrypt('vault:v1:QUJDRA==', context)).rejects.toBeInstanceOf(expected);
  });

  it('treats a refused decrypt as a failed authentication and a refused encrypt as configuration', async () => {
    const { transit } = client(() => json(400, { errors: ['synthetic provider detail'] }));
    await expect(transit.decrypt('vault:v1:QUJDRA==', context)).rejects.toBeInstanceOf(
      DecryptionError,
    );
    await expect(transit.encrypt(plaintext, context)).rejects.toBeInstanceOf(KeyConfigurationError);
  });

  it('reports a network failure, a timeout and a redirect as unavailable', async () => {
    const { transit } = client(() => {
      throw new TypeError('fetch failed');
    });
    await expect(transit.encrypt(plaintext, context)).rejects.toBeInstanceOf(
      KeyProviderUnavailableError,
    );
    const slow = new TransitClient({
      address: 'https://bao.example.test',
      mount: 'transit',
      keyName: 'envvault',
      token: () => Promise.resolve(TOKEN),
      timeoutMs: 20,
      fetch: ((_url: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
        })) as unknown as typeof fetch,
    });
    await expect(slow.encrypt(plaintext, context)).rejects.toBeInstanceOf(
      KeyProviderUnavailableError,
    );
  });

  it('keeps the token, the address and the provider text out of every error', async () => {
    const answers = [
      () => json(403, { errors: [`permission denied for ${TOKEN}`] }),
      () => json(400, { errors: ['synthetic provider detail'] }),
      () => json(503, { errors: ['synthetic provider detail'] }),
      () => new Response('<html>synthetic provider detail</html>', { status: 200 }),
    ];
    for (const answer of answers) {
      const { transit } = client(answer);
      const error = (await transit.encrypt(plaintext, context).catch((e: unknown) => e)) as Error;
      expect(error.cause).toBeUndefined();
      const text = `${error.message} ${JSON.stringify(error)}`;
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain('bao.example.test');
      expect(text).not.toContain('synthetic provider detail');
    }
  });

  it('refuses answers that are not what Transit returns', async () => {
    for (const body of [
      {},
      { data: null },
      { data: { ciphertext: 7 } },
      { data: { ciphertext: 'plain' } },
    ]) {
      const { transit } = client(() => json(200, body));
      await expect(transit.encrypt(plaintext, context)).rejects.toBeInstanceOf(
        KeyConfigurationError,
      );
    }
    const { transit } = client(() => json(200, { data: { plaintext: 42 } }));
    await expect(transit.decrypt('vault:v1:QUJDRA==', context)).rejects.toBeInstanceOf(
      KeyConfigurationError,
    );
  });

  it('never calls the provider without a context or with a malformed ciphertext', async () => {
    const { transit, calls } = client(() => json(200, { data: {} }));
    await expect(transit.encrypt(plaintext, Buffer.alloc(0))).rejects.toBeInstanceOf(
      CryptoInputError,
    );
    await expect(transit.decrypt('vault:v1:QUJDRA==', Buffer.alloc(0))).rejects.toBeInstanceOf(
      CryptoInputError,
    );
    await expect(transit.decrypt('not-transit', context)).rejects.toBeInstanceOf(
      KeyConfigurationError,
    );
    expect(calls).toHaveLength(0);
  });

  it('accepts https anywhere and http only on loopback', () => {
    const make = (address: string, mount = 'transit', keyName = 'envvault') =>
      new TransitClient({ address, mount, keyName, token: () => Promise.resolve(TOKEN) });
    expect(() => make('https://bao.example.test:8200')).not.toThrow();
    expect(() => make('http://127.0.0.1:8200')).not.toThrow();
    expect(() => make('http://localhost:8200')).not.toThrow();
    for (const address of [
      'http://bao.example.test:8200',
      'http://10.0.0.5:8200',
      'ftp://bao.example.test',
      'https://user:pass@bao.example.test',
      'https://bao.example.test/?x=1',
      'not a url',
    ]) {
      expect(() => make(address), address).toThrow(KeyConfigurationError);
    }
    for (const name of ['', '../sys', 'a/b', 'a b', 'x'.repeat(65)]) {
      expect(() => make('https://bao.example.test', name), name).toThrow(KeyConfigurationError);
      expect(() => make('https://bao.example.test', 'transit', name), name).toThrow(
        KeyConfigurationError,
      );
    }
  });

  it('sends the namespace only when one is configured', async () => {
    const plain = client(() => json(200, { data: { ciphertext: 'vault:v1:QUJDRA==' } }));
    await plain.transit.encrypt(plaintext, context);
    expect(plain.calls[0]?.init.headers).not.toHaveProperty('x-vault-namespace');
    const scoped = client(() => json(200, { data: { ciphertext: 'vault:v1:QUJDRA==' } }), {
      namespace: 'team',
    });
    await scoped.transit.encrypt(plaintext, context);
    expect(scoped.calls[0]?.init.headers).toMatchObject({ 'x-vault-namespace': 'team' });
  });
});
