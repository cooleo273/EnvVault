import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CryptoInputError,
  DecryptionError,
  KeyAccessDeniedError,
  KeyConfigurationError,
  KeyNotFoundError,
  KeyProviderUnavailableError,
} from '../errors.js';
import { generateKeyring } from '../local/keyring.js';
import { LocalKeyProvider } from '../local/local-provider.js';
import type { DataKeyContext, KeyManagementProvider, WrappedDataKey } from '../provider.js';
import { SecretCipher, type SecretEncryptionContext } from '../secret-cipher.js';
import type { WorkspaceKekReference } from './context.js';
import { MigratingKeyProvider } from './migrating-provider.js';
import {
  type StoredWorkspaceKek,
  type WorkspaceKekStore,
  WorkspaceKeyProvider,
} from './workspace-key-provider.js';

// Synthetic values only.
const VALUE = 'synthetic-kek-value-8f2c1b';
const TTL = 300_000;

class MemoryStore implements WorkspaceKekStore {
  readonly rows: (StoredWorkspaceKek & { active: boolean })[] = [];

  active(workspaceId: string) {
    return Promise.resolve(
      this.rows.find((r) => r.workspaceId === workspaceId && r.active) ?? null,
    );
  }

  find(reference: WorkspaceKekReference) {
    return Promise.resolve(
      this.rows.find(
        (r) =>
          r.workspaceId === reference.workspaceId &&
          r.keyId === reference.keyId &&
          r.keyVersion === reference.keyVersion,
      ) ?? null,
    );
  }

  activate(kek: StoredWorkspaceKek, replaces: number | null) {
    const current = this.rows.find((r) => r.workspaceId === kek.workspaceId && r.active);
    if ((current?.keyVersion ?? null) !== replaces) {
      if (!current) throw new Error('nothing to replace');
      return Promise.resolve(current);
    }
    if (current) current.active = false;
    const row = { ...kek, active: true };
    this.rows.push(row);
    return Promise.resolve(row);
  }
}

/** A root provider that counts calls and can be told to fail. */
function countingRoot() {
  const local = new LocalKeyProvider(generateKeyring(), { nodeEnv: 'test' });
  const state = { wraps: 0, unwraps: 0, attempts: 0, failure: null as Error | null };
  const guard = () => {
    state.attempts += 1;
    if (state.failure) throw state.failure;
  };
  const root: KeyManagementProvider = {
    providerId: local.providerId,
    validateKeyConfiguration: () => local.validateKeyConfiguration(),
    getActiveKeyVersion: () => local.getActiveKeyVersion(),
    listKeyMetadata: () => local.listKeyMetadata(),
    rotateWrappingKey: () => local.rotateWrappingKey(),
    generateDataKey: async (context: DataKeyContext) => {
      guard();
      state.wraps += 1;
      return local.generateDataKey(context);
    },
    wrapDataKey: async (key, context) => {
      guard();
      state.wraps += 1;
      return local.wrapDataKey(key, context);
    },
    unwrapDataKey: async (wrapped: WrappedDataKey, context: DataKeyContext) => {
      guard();
      state.unwraps += 1;
      return local.unwrapDataKey(wrapped, context);
    },
  };
  return { root, state, local };
}

function setup(options: { cacheTtlMs?: number } = {}) {
  const store = new MemoryStore();
  const counting = countingRoot();
  const clock = { now: 1_000_000 };
  const provider = new WorkspaceKeyProvider({
    store,
    root: () => Promise.resolve(counting.root),
    now: () => clock.now,
    ...options,
  });
  return { store, provider, clock, cipher: new SecretCipher(provider), ...counting };
}

const contextIn = (workspaceId: string): SecretEncryptionContext => ({
  workspaceId,
  projectId: randomUUID(),
  environmentId: randomUUID(),
  secretId: randomUUID(),
  secretVersionId: randomUUID(),
});

describe('WorkspaceKeyProvider', () => {
  it('creates one key per workspace and asks the root provider only for that', async () => {
    const { cipher, state, store } = setup();
    const workspace = randomUUID();
    const first = contextIn(workspace);
    const envelope = await cipher.encryptSecret(VALUE, first);
    expect(envelope).toMatchObject({ providerId: 'kek', keyVersion: 1 });
    expect(envelope.keyId).toBe(store.rows[0]?.keyId);
    for (let i = 0; i < 20; i += 1) await cipher.encryptSecret(VALUE, contextIn(workspace));
    expect(await cipher.decryptSecret(envelope, first)).toBe(VALUE);
    expect(state).toMatchObject({ wraps: 1, unwraps: 0 });
    expect(store.rows).toHaveLength(1);

    await cipher.encryptSecret(VALUE, contextIn(randomUUID()));
    expect(store.rows).toHaveLength(2);
    expect(store.rows[0]?.keyId).not.toBe(store.rows[1]?.keyId);
  });

  it('stores the workspace key only wrapped', async () => {
    const { cipher, store, provider } = setup();
    const context = contextIn(randomUUID());
    const envelope = await cipher.encryptSecret(VALUE, context);
    const stored = JSON.stringify(store.rows, (_k, v: unknown) =>
      Buffer.isBuffer(v) ? v.toString('base64') : v,
    );
    expect(stored).not.toContain(VALUE);
    expect(store.rows[0]?.wrapping.providerId).toBe('local');
    // 61 bytes: the same wrap format as the local provider, under the workspace key.
    expect(envelope.wrappedKey).toHaveLength(61);
    provider.destroy();
  });

  it('never opens a data key for another workspace, secret or version', async () => {
    const { cipher } = setup();
    const context = contextIn(randomUUID());
    const envelope = await cipher.encryptSecret(VALUE, context);
    await expect(
      cipher.decryptSecret(envelope, { ...context, secretVersionId: randomUUID() }),
    ).rejects.toBeInstanceOf(DecryptionError);
    await expect(
      cipher.decryptSecret(envelope, { ...context, secretId: randomUUID() }),
    ).rejects.toBeInstanceOf(DecryptionError);
    // Another workspace does not even hold a key with that id.
    const other = contextIn(randomUUID());
    await cipher.encryptSecret(VALUE, other);
    await expect(
      cipher.decryptSecret(envelope, { ...context, workspaceId: other.workspaceId }),
    ).rejects.toBeInstanceOf(KeyNotFoundError);
  });

  it('asks the root provider again once the cache period has passed', async () => {
    const { cipher, state, clock } = setup();
    const context = contextIn(randomUUID());
    const envelope = await cipher.encryptSecret(VALUE, context);
    clock.now += TTL - 1;
    await cipher.decryptSecret(envelope, context);
    expect(state.unwraps).toBe(0);
    clock.now += 2;
    await cipher.decryptSecret(envelope, context);
    await cipher.decryptSecret(envelope, context);
    expect(state.unwraps).toBe(1);
  });

  it('keeps working from the cache while the provider is down, then fails closed', async () => {
    const { cipher, state, clock } = setup();
    const context = contextIn(randomUUID());
    const envelope = await cipher.encryptSecret(VALUE, context);
    state.failure = new KeyProviderUnavailableError();
    expect(await cipher.decryptSecret(envelope, context)).toBe(VALUE);
    await cipher.encryptSecret(VALUE, contextIn(context.workspaceId));

    clock.now += TTL + 1;
    await expect(cipher.decryptSecret(envelope, context)).rejects.toBeInstanceOf(
      KeyProviderUnavailableError,
    );
    await expect(
      cipher.encryptSecret(VALUE, contextIn(context.workspaceId)),
    ).rejects.toBeInstanceOf(KeyProviderUnavailableError);
    // A workspace that never had a key cannot get one either.
    await expect(cipher.encryptSecret(VALUE, contextIn(randomUUID()))).rejects.toBeInstanceOf(
      KeyProviderUnavailableError,
    );
  });

  it('remembers a failure briefly instead of calling a dead provider in a loop', async () => {
    const { cipher, state, clock } = setup();
    const context = contextIn(randomUUID());
    const envelope = await cipher.encryptSecret(VALUE, context);
    clock.now += TTL + 1;
    state.failure = new KeyProviderUnavailableError();
    const before = state.attempts;
    for (let i = 0; i < 5; i += 1) {
      await expect(cipher.decryptSecret(envelope, context)).rejects.toBeInstanceOf(
        KeyProviderUnavailableError,
      );
    }
    expect(state.attempts - before).toBe(1);
    clock.now += 10_001;
    state.failure = null;
    expect(await cipher.decryptSecret(envelope, context)).toBe(VALUE);
  });

  it('reports revoked access once the cached key is gone', async () => {
    const { cipher, state, provider } = setup();
    const context = contextIn(randomUUID());
    const envelope = await cipher.encryptSecret(VALUE, context);
    state.failure = new KeyAccessDeniedError();
    provider.flush(context.workspaceId);
    await expect(cipher.decryptSecret(envelope, context)).rejects.toBeInstanceOf(
      KeyAccessDeniedError,
    );
  });

  it('zeroes cached keys when a workspace is flushed, and only that workspace', async () => {
    const { cipher, state, provider } = setup();
    const one = contextIn(randomUUID());
    const two = contextIn(randomUUID());
    const first = await cipher.encryptSecret(VALUE, one);
    const second = await cipher.encryptSecret(VALUE, two);
    provider.flush(one.workspaceId);
    await cipher.decryptSecret(second, two);
    expect(state.unwraps).toBe(0);
    await cipher.decryptSecret(first, one);
    expect(state.unwraps).toBe(1);
  });

  it('creates a single key when many first writes arrive together', async () => {
    const { cipher, store, state } = setup();
    const workspace = randomUUID();
    await Promise.all(
      Array.from({ length: 12 }, () => cipher.encryptSecret(VALUE, contextIn(workspace))),
    );
    expect(store.rows).toHaveLength(1);
    expect(state.wraps).toBe(1);
  });

  it('uses the key another instance stored first', async () => {
    const store = new MemoryStore();
    const { root } = countingRoot();
    const instance = () =>
      new SecretCipher(new WorkspaceKeyProvider({ store, root: () => Promise.resolve(root) }));
    const [a, b] = [instance(), instance()];
    const context = contextIn(randomUUID());
    const [fromA, fromB] = await Promise.all([
      a.encryptSecret(VALUE, context),
      b.encryptSecret(VALUE, context),
    ]);
    expect(store.rows.filter((r) => r.active)).toHaveLength(1);
    expect(fromA.keyId).toBe(fromB.keyId);
    expect(await b.decryptSecret(fromA, context)).toBe(VALUE);
    expect(await a.decryptSecret(fromB, context)).toBe(VALUE);
  });

  it('rotates a workspace key: new writes use it, old envelopes still open, rewrap moves them', async () => {
    const { cipher, provider, store } = setup();
    const context = contextIn(randomUUID());
    const old = await cipher.encryptSecret(VALUE, context);
    const rotated = await provider.rotateWorkspaceKey(context.workspaceId);
    expect(rotated.keyVersion).toBe(2);
    expect(store.rows.filter((r) => r.active).map((r) => r.keyVersion)).toEqual([2]);
    const fresh = await cipher.encryptSecret(VALUE, context);
    expect(fresh).toMatchObject({ keyId: rotated.keyId, keyVersion: 2 });
    expect(await cipher.decryptSecret(old, context)).toBe(VALUE);

    const moved = await cipher.rewrapSecret(old, context);
    expect(moved.changed).toBe(true);
    expect(moved.envelope).toMatchObject({ keyId: rotated.keyId, keyVersion: 2 });
    expect(moved.envelope.ciphertext.equals(old.ciphertext)).toBe(true);
    expect((await cipher.rewrapSecret(moved.envelope, context)).changed).toBe(false);
  });

  it('refuses what it is not for', async () => {
    const { provider } = setup();
    const kek: DataKeyContext = {
      purpose: 'workspace-kek',
      fields: [['workspaceId', randomUUID()]],
    };
    await expect(provider.generateDataKey(kek)).rejects.toBeInstanceOf(CryptoInputError);
    await expect(
      provider.generateDataKey({ purpose: 'secret-value', fields: [] }),
    ).rejects.toBeInstanceOf(CryptoInputError);
    await expect(provider.getActiveKeyVersion()).rejects.toBeInstanceOf(CryptoInputError);
    await expect(provider.rotateWrappingKey()).rejects.toBeInstanceOf(KeyConfigurationError);
    expect(() => setup({ cacheTtlMs: 1_000 })).toThrow(KeyConfigurationError);
    expect(() => setup({ cacheTtlMs: 3_600_000 })).toThrow(KeyConfigurationError);
  });

  it('refuses a workspace key whose stored wrapping belongs to another root provider', async () => {
    const { cipher, store, provider } = setup();
    const context = contextIn(randomUUID());
    const envelope = await cipher.encryptSecret(VALUE, context);
    const row = store.rows[0];
    if (row) Object.assign(row, { wrapping: { ...row.wrapping, providerId: 'openbao' } });
    provider.flush();
    await expect(cipher.decryptSecret(envelope, context)).rejects.toBeInstanceOf(KeyNotFoundError);
  });
});

describe('migration between providers', () => {
  function world() {
    const store = new MemoryStore();
    const local = new LocalKeyProvider(generateKeyring(), { nodeEnv: 'test' });
    const kek = new WorkspaceKeyProvider({ store, root: () => Promise.resolve(local) });
    return {
      local,
      kek,
      legacy: new SecretCipher(local),
      forward: new SecretCipher(new MigratingKeyProvider(kek, [local])),
      reverse: new SecretCipher(new MigratingKeyProvider(local, [kek])),
      after: new SecretCipher(kek),
    };
  }

  it('reads old envelopes by the provider they name and writes new ones to the new path', async () => {
    const { legacy, forward } = world();
    const context = contextIn(randomUUID());
    const old = await legacy.encryptSecret(VALUE, context);
    expect(old.providerId).toBe('local');
    expect(await forward.decryptSecret(old, context)).toBe(VALUE);
    expect((await forward.encryptSecret(VALUE, context)).providerId).toBe('kek');
  });

  it('rewraps onto the workspace key without touching the ciphertext', async () => {
    const { legacy, forward, after } = world();
    const context = contextIn(randomUUID());
    const old = await legacy.encryptSecret(VALUE, context);
    const moved = await forward.rewrapSecret(old, context);
    expect(moved.changed).toBe(true);
    expect(moved.envelope.providerId).toBe('kek');
    for (const field of ['ciphertext', 'nonce', 'tag'] as const) {
      expect(moved.envelope[field].equals(old[field]), field).toBe(true);
    }
    expect(await after.decryptSecret(moved.envelope, context)).toBe(VALUE);
    expect((await forward.rewrapSecret(moved.envelope, context)).changed).toBe(false);
  });

  it('rewraps back to the local keyring, which then needs nothing else', async () => {
    const { legacy, forward, reverse } = world();
    const context = contextIn(randomUUID());
    const original = await legacy.encryptSecret(VALUE, context);
    const migrated = (await forward.rewrapSecret(original, context)).envelope;
    const written = await forward.encryptSecret(`${VALUE}-new`, context);

    for (const [envelope, value] of [
      [migrated, VALUE],
      [written, `${VALUE}-new`],
    ] as const) {
      const back = await reverse.rewrapSecret(envelope, context);
      expect(back.changed).toBe(true);
      expect(back.envelope.providerId).toBe('local');
      expect(back.envelope.ciphertext.equals(envelope.ciphertext)).toBe(true);
      expect(await legacy.decryptSecret(back.envelope, context)).toBe(value);
      expect((await reverse.rewrapSecret(back.envelope, context)).changed).toBe(false);
    }
  });

  it('never falls back: after cut over an old envelope is refused, not tried elsewhere', async () => {
    const { legacy, after } = world();
    const context = contextIn(randomUUID());
    const old = await legacy.encryptSecret(VALUE, context);
    await expect(after.decryptSecret(old, context)).rejects.toBeInstanceOf(KeyNotFoundError);
    await expect(after.rewrapSecret(old, context)).rejects.toBeInstanceOf(KeyNotFoundError);
  });

  it('refuses two providers with one id', () => {
    const { local, kek } = world();
    expect(() => new MigratingKeyProvider(kek, [local, local])).toThrow(KeyConfigurationError);
  });
});
