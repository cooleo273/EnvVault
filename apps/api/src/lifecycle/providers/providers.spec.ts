import { describe, expect, it, vi } from 'vitest';
import type { ProviderConfig } from '@envvault/shared';
import type { Env } from '../../config/env.js';
import { MockProvider } from './mock.provider.js';
import { RotationProviderError } from './provider.js';
import { RotationProviders } from './registry.js';
import { VercelTokenProvider } from './vercel-token.provider.js';

const registry = (nodeEnv: string) => new RotationProviders({ NODE_ENV: nodeEnv } as Env);
const ctx = (rotationId: string, config: ProviderConfig = {}) => ({
  workspaceId: 'w',
  secretId: 's',
  rotationId,
  config,
});
// The mock throws before it returns a promise, which an awaiting caller never notices.
const attempt = <T>(run: () => Promise<T>) => Promise.resolve().then(run);
const code = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return null;
};

describe('RotationProviders', () => {
  it('offers the mock provider outside production only', () => {
    expect(registry('test').resolve('MANAGED', 'mock').info.key).toBe('mock');
    expect(code(() => registry('production').resolve('MANAGED', 'mock'))).toBe(
      'ROTATION_PROVIDER_INVALID',
    );
    expect(
      registry('production')
        .list()
        .find((p) => p.key === 'mock'),
    ).toMatchObject({ available: false });
  });

  it('accepts only registered keys, and never the manual adapter for a managed credential', () => {
    const providers = registry('test');
    for (const key of ['nowhere', '', null, 'manual', 'vercel_token', '__proto__']) {
      expect(code(() => providers.resolve('MANAGED', key))).toBe('ROTATION_PROVIDER_INVALID');
    }
    // A manual policy uses the manual adapter whatever key it carries.
    expect(providers.resolve('MANUAL', 'mock').info.key).toBe('manual');
  });

  it('refuses settings an adapter did not declare, including anything that names an address', () => {
    const providers = registry('test');
    const refused: ProviderConfig[] = [
      { url: 'http://169.254.169.254/' },
      { endpoint: 'http://localhost:5432' },
      { host: 'internal.example' },
      { baseUrl: 'https://example.test' },
      { failAt: 'everything' },
      { ttlDays: 0 },
      { overlap: 'no' },
    ];
    for (const config of refused) {
      expect(code(() => providers.check('MANAGED', 'mock', config))).toBe(
        'ROTATION_PROVIDER_INVALID',
      );
    }
    expect(code(() => providers.check('MANUAL', null, { anything: true }))).toBe(
      'ROTATION_PROVIDER_INVALID',
    );
    expect(providers.check('MANAGED', 'mock', { ttlDays: 30, overlap: false }).info.key).toBe(
      'mock',
    );
  });
});

describe('VercelTokenProvider', () => {
  it('is unavailable and makes no request', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    const provider = new VercelTokenProvider();
    expect(provider.info).toMatchObject({ available: false });
    expect(Object.values(provider.info.capabilities).every((c) => !c)).toBe(true);
    await expect(Promise.resolve().then(() => provider.create())).rejects.toBeInstanceOf(
      RotationProviderError,
    );
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockRestore();
  });
});

describe('MockProvider', () => {
  it('behaves like an issuer: pending until activated, invalid once revoked', async () => {
    const mock = new MockProvider(true);
    const created = await mock.create(ctx('r1'));
    const id = created.externalId ?? '';
    expect(await mock.status(ctx('r1'), id)).toBe('PENDING');
    expect((await mock.validate(ctx('r1'), { value: created.value, externalId: id })).status).toBe(
      'VALID',
    );
    expect((await mock.validate(ctx('r1'), { value: 'guess', externalId: id })).status).toBe(
      'INVALID',
    );
    await mock.activate(ctx('r1'), id);
    expect(await mock.status(ctx('r1'), id)).toBe('ACTIVE');
    await mock.revoke(ctx('r1'), id);
    await mock.revoke(ctx('r1'), id);
    expect((await mock.validate(ctx('r1'), { value: created.value, externalId: id })).status).toBe(
      'INVALID',
    );
    expect(mock.inspect('s')).toEqual([{ id, state: 'REVOKED', rotationId: 'r1' }]);
  });

  it('returns the same credential for a repeated create unless told not to', async () => {
    const mock = new MockProvider(true);
    const first = await mock.create(ctx('r1'));
    expect((await mock.create(ctx('r1'))).externalId).toBe(first.externalId);
    expect((await mock.create(ctx('r2'))).externalId).not.toBe(first.externalId);
    const other = await mock.create(ctx('r1', { idempotent: false }));
    expect(other.externalId).not.toBe(first.externalId);
    expect(mock.deduplicatesCreate({})).toBe(true);
    expect(mock.deduplicatesCreate({ idempotent: false })).toBe(false);
  });

  it('issues the credential before a timeout at create, as a lost response would', async () => {
    const mock = new MockProvider(true);
    const config = { failAt: 'create', failWith: 'timeout', failTimes: 1 };
    await expect(attempt(() => mock.create(ctx('r1', config)))).rejects.toMatchObject({
      failure: 'UNCERTAIN',
    });
    expect(mock.inspect('s')).toHaveLength(1);
    expect(await mock.identify(ctx('r1', config))).toBe(mock.inspect('s')[0]?.id);
    await expect(
      attempt(() => mock.create(ctx('r2', { failAt: 'create', failWith: 'permanent' }))),
    ).rejects.toMatchObject({ failure: 'PERMANENT' });
    expect(mock.inspect('s')).toHaveLength(1);
  });
});
