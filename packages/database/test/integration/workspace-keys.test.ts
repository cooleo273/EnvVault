import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createRepositories } from '../../src/repositories/index.js';
import { createAuthorizedWorkspaceScope } from '../../src/scope.js';
import type { WorkspaceKeyRecord } from '../../src/repositories/secret.repository.js';
import { withTransaction } from '../../src/transaction.js';
import {
  createTenant,
  disconnectTestDb,
  expectTriggerRejection,
  expectViolation,
  type Tenant,
  testDb,
  truncateAll,
} from './helpers.js';

const db = testDb();
const repos = createRepositories(db);

describe('workspace keys', () => {
  let t: Tenant;
  let other: Tenant;

  beforeEach(async () => {
    await truncateAll(db);
    t = await createTenant(db, 'keys');
    other = await createTenant(db, 'keys-other');
  });

  afterAll(disconnectTestDb);

  // Synthetic bytes standing in for a provider's wrapped key.
  const key = (workspaceId: string, keyVersion: number): WorkspaceKeyRecord => ({
    workspaceId,
    keyId: randomUUID(),
    keyVersion,
    wrappedKey: randomBytes(64),
    rootProvider: 'openbao',
    rootKeyRef: 'transit/envvault',
    rootKeyVersion: 1,
  });

  const activate = (record: WorkspaceKeyRecord, replaces: number | null) =>
    withTransaction(db, (tx) => createRepositories(tx).workspaceKeys.activate(record, replaces));

  it('stores the first key as active and demotes the key that was active before', async () => {
    expect(await repos.workspaceKeys.active(t.workspaceId)).toBeNull();
    const first = key(t.workspaceId, 1);
    expect(await activate(first, null)).toEqual(first);
    const stored = await repos.workspaceKeys.active(t.workspaceId);
    expect(stored).toMatchObject({ keyId: first.keyId, keyVersion: 1, rootProvider: 'openbao' });
    expect(Buffer.from(stored?.wrappedKey ?? []).equals(first.wrappedKey as Buffer)).toBe(true);

    const rows = await db.encryptionKey.findMany({
      where: { workspaceId: t.workspaceId },
      orderBy: { version: 'asc' },
    });
    // The tenant fixture's own key row was active until now.
    expect(rows.map((r) => [r.kmsProvider, r.status])).toEqual([
      [rows[0]?.kmsProvider, 'DECRYPT_ONLY'],
      ['kek', 'ACTIVE'],
    ]);
    expect(rows[1]).toMatchObject({ id: first.keyId, kmsKeyRef: first.keyId });
    expect(rows[1]?.verifiedAt).toBeInstanceOf(Date);
  });

  it('lets one of two concurrent first keys win and gives both callers the winner', async () => {
    const [a, b] = [key(t.workspaceId, 1), key(t.workspaceId, 1)];
    const [fromA, fromB] = await Promise.all([activate(a, null), activate(b, null)]);
    expect(fromA.keyId).toBe(fromB.keyId);
    expect([a.keyId, b.keyId]).toContain(fromA.keyId);
    expect(await db.encryptionKey.count({ where: { kmsProvider: 'kek' } })).toBe(1);
  });

  it('adds a version only on top of the version the caller saw', async () => {
    const first = key(t.workspaceId, 1);
    await activate(first, null);
    const second = key(t.workspaceId, 2);
    expect((await activate(second, 1)).keyId).toBe(second.keyId);
    // A caller that still believes version 1 is newest gets version 2 back.
    expect((await activate(key(t.workspaceId, 2), 1)).keyId).toBe(second.keyId);
    expect((await repos.workspaceKeys.active(t.workspaceId))?.keyVersion).toBe(2);
    expect(await repos.workspaceKeys.find(first)).toMatchObject({ keyVersion: 1 });
    expect(
      await db.encryptionKey.count({ where: { workspaceId: t.workspaceId, status: 'ACTIVE' } }),
    ).toBe(1);
  });

  it('never returns a key to another workspace', async () => {
    const mine = key(t.workspaceId, 1);
    await activate(mine, null);
    expect(await repos.workspaceKeys.find({ ...mine, workspaceId: other.workspaceId })).toBeNull();
    expect(await repos.workspaceKeys.find({ ...mine, keyVersion: 2 })).toBeNull();
    expect(await repos.workspaceKeys.active(other.workspaceId)).toBeNull();
    const scope = (tenant: Tenant) => createAuthorizedWorkspaceScope(tenant.workspaceId);
    expect(await repos.encryptionKeys.find(scope(t), 'kek', mine.keyId)).toEqual({
      id: mine.keyId,
    });
    expect(await repos.encryptionKeys.find(scope(other), 'kek', mine.keyId)).toBeNull();
  });

  it('does not hand out a retired key', async () => {
    const first = key(t.workspaceId, 1);
    await activate(first, null);
    await activate(key(t.workspaceId, 2), 1);
    await db.encryptionKey.update({
      where: { id: first.keyId },
      data: { status: 'RETIRED', retiredAt: new Date() },
    });
    expect(await repos.workspaceKeys.find(first)).toBeNull();
  });

  describe('constraints', () => {
    const insert = (data: object) =>
      db.encryptionKey.create({
        data: {
          workspaceId: t.workspaceId,
          version: 50,
          kmsProvider: 'kek',
          kmsKeyRef: 'x',
          status: 'DECRYPT_ONLY',
          ...data,
        } as never,
      });
    const wrapping = {
      keyVersion: 1,
      wrappedKey: randomBytes(32),
      rootProvider: 'openbao',
      rootKeyRef: 'transit/envvault',
      rootKeyVersion: 1,
    };

    it('requires a complete wrapping on a workspace key, and none on any other key', async () => {
      const id = randomUUID();
      await expectViolation(insert({ id, kmsKeyRef: id }), 'check', 'encryption_keys_kek_chk');
      await expectViolation(
        insert({ id, kmsKeyRef: id, ...wrapping, rootKeyRef: null }),
        'check',
        'encryption_keys_wrapping_chk',
      );
      await expectViolation(
        insert({ kmsProvider: 'local', kmsKeyRef: 'local-key', ...wrapping }),
        'check',
        'encryption_keys_kek_chk',
      );
      await expectViolation(
        insert({ id, kmsKeyRef: id, ...wrapping, wrappedKey: Buffer.alloc(0) }),
        'check',
        'encryption_keys_wrapping_chk',
      );
      await expectViolation(
        insert({ id, kmsKeyRef: id, ...wrapping, wrappedKey: randomBytes(4097) }),
        'check',
        'encryption_keys_wrapping_chk',
      );
    });

    it('names a workspace key by its row id and never wraps one with another', async () => {
      const id = randomUUID();
      await expectViolation(
        insert({ id, kmsKeyRef: randomUUID(), ...wrapping }),
        'check',
        'encryption_keys_kek_ref_chk',
      );
      await expectViolation(
        insert({ id, kmsKeyRef: id, ...wrapping, rootProvider: 'kek' }),
        'check',
        'encryption_keys_root_chk',
      );
    });

    it('keeps one row per workspace and key version', async () => {
      await activate(key(t.workspaceId, 1), null);
      const id = randomUUID();
      await expectViolation(
        insert({ id, kmsKeyRef: id, ...wrapping }),
        'unique',
        'encryption_keys_workspace_key_version_key',
      );
      // The same version number in another workspace is a different key.
      await expect(activate(key(other.workspaceId, 1), null)).resolves.toBeDefined();
    });

    it('never changes the version of a stored key, but lets its wrapping move', async () => {
      const first = key(t.workspaceId, 1);
      await activate(first, null);
      await expectTriggerRejection(
        db.encryptionKey.update({ where: { id: first.keyId }, data: { keyVersion: 9 } }),
        /immutable/,
      );
      await expect(
        db.encryptionKey.update({
          where: { id: first.keyId },
          data: {
            previousWrappedKey: Buffer.from(first.wrappedKey),
            previousRootProvider: first.rootProvider,
            previousRootKeyRef: first.rootKeyRef,
            previousRootKeyVersion: first.rootKeyVersion,
            wrappedKey: randomBytes(48),
            rootKeyRef: 'transit/customer',
          },
        }),
      ).resolves.toBeDefined();
      await expectViolation(
        db.encryptionKey.update({
          where: { id: first.keyId },
          data: { previousRootKeyRef: null },
        }),
        'check',
        'encryption_keys_previous_wrapping_chk',
      );
    });
  });

  describe('a workspace on a customer key', () => {
    const credential = (workspaceId: string, changeRequestId = randomUUID()) => ({
      id: randomUUID(),
      workspaceId,
      changeRequestId,
      // Synthetic bytes standing in for a sealed credential.
      ciphertext: randomBytes(40),
      iv: randomBytes(12),
      authTag: randomBytes(16),
      wrappedKey: randomBytes(64),
      rootProvider: 'openbao',
      rootKeyRef: 'transit/envvault',
      rootKeyVersion: 1,
    });
    const put = (
      workspaceId: string,
      provider: 'PLATFORM' | 'VAULT_TRANSIT',
      credentialId: string | null,
      previousWrappingExpiresAt: Date | null = null,
    ) =>
      repos.workspaceKeyConfigs.put({
        workspaceId,
        provider,
        settings: provider === 'PLATFORM' ? {} : { address: 'https://vault.customer.example.test' },
        credentialId,
        changeRequestId: randomUUID(),
        previousWrappingExpiresAt,
        now: new Date(),
      });

    it('has no configuration until it leaves the platform key', async () => {
      expect(await repos.workspaceKeyConfigs.get(t.workspaceId)).toBeNull();
      expect(await repos.workspaceKeyConfigs.onCustomerKeys()).toEqual([]);
    });

    it('stores a configuration with its credential, and keeps credentials apart per workspace', async () => {
      const mine = credential(t.workspaceId);
      await repos.workspaceKeyConfigs.addCredential(mine);
      await put(t.workspaceId, 'VAULT_TRANSIT', mine.id);
      expect(await repos.workspaceKeyConfigs.get(t.workspaceId)).toMatchObject({
        provider: 'VAULT_TRANSIT',
        credentialId: mine.id,
        status: 'ACTIVE',
        settings: { address: 'https://vault.customer.example.test' },
      });
      expect(await repos.workspaceKeyConfigs.onCustomerKeys()).toEqual([t.workspaceId]);
      expect(await repos.workspaceKeyConfigs.credential(t.workspaceId, mine.id)).toMatchObject({
        id: mine.id,
      });
      expect(await repos.workspaceKeyConfigs.credential(other.workspaceId, mine.id)).toBeNull();
      expect(
        await repos.workspaceKeyConfigs.credentialOfRequest(
          other.workspaceId,
          mine.changeRequestId,
        ),
      ).toBeNull();
    });

    it('ties a credential to the provider that needs one', async () => {
      const mine = credential(t.workspaceId);
      await repos.workspaceKeyConfigs.addCredential(mine);
      await expectViolation(
        put(t.workspaceId, 'VAULT_TRANSIT', null),
        'check',
        'workspace_key_configs_credential_chk',
      );
      await expectViolation(
        put(t.workspaceId, 'PLATFORM', mine.id),
        'check',
        'workspace_key_configs_credential_chk',
      );
      await expectViolation(
        db.workspaceKeyConfig.create({
          data: { workspaceId: t.workspaceId, provider: 'AWS_KMS', credentialId: mine.id },
        }),
        // An unknown provider breaks two rules; which one is named first is not ours to choose.
        'check',
      );
    });

    it('never lets a stored credential change, and keeps one that is in use', async () => {
      const mine = credential(t.workspaceId);
      await repos.workspaceKeyConfigs.addCredential(mine);
      await expectTriggerRejection(
        db.workspaceKeyCredential.update({
          where: { id: mine.id },
          data: { ciphertext: randomBytes(40) },
        }),
        /immutable/,
      );
      await expectViolation(
        repos.workspaceKeyConfigs.addCredential({
          ...credential(t.workspaceId),
          rootProvider: 'kek',
        }),
        'check',
        'workspace_key_credentials_root_chk',
      );
      await expectViolation(
        repos.workspaceKeyConfigs.addCredential({
          ...credential(t.workspaceId),
          iv: randomBytes(8),
        }),
        'check',
        'workspace_key_credentials_envelope_chk',
      );
      await put(t.workspaceId, 'VAULT_TRANSIT', mine.id);
      const unused = credential(t.workspaceId);
      await repos.workspaceKeyConfigs.addCredential(unused);
      // Only what the configuration does not use is removed.
      expect(await repos.workspaceKeyConfigs.deleteUnusedCredentials(t.workspaceId)).toBe(1);
      expect(await db.workspaceKeyCredential.count()).toBe(1);
      await expectViolation(
        db.workspaceKeyCredential.delete({ where: { id: mine.id } }),
        'foreign_key',
      );
    });

    it('moves the wrapping of a key and keeps the old one until it is dropped', async () => {
      const first = key(t.workspaceId, 1);
      await activate(first, null);
      const next = {
        wrappedKey: randomBytes(70),
        rootProvider: 'vault_transit',
        rootKeyRef: 'transit/customer',
        rootKeyVersion: 3,
      };
      expect(await repos.workspaceKeys.moveWrapping(first, next)).toBe(true);
      // A second mover that read the old wrapping changes nothing.
      expect(await repos.workspaceKeys.moveWrapping(first, next)).toBe(false);
      const [stored] = await repos.workspaceKeys.versions(t.workspaceId);
      expect(stored).toMatchObject({
        keyId: first.keyId,
        keyVersion: 1,
        rootProvider: 'vault_transit',
        rootKeyRef: 'transit/customer',
        rootKeyVersion: 3,
      });
      const row = await db.encryptionKey.findUniqueOrThrow({ where: { id: first.keyId } });
      expect(row).toMatchObject({ previousRootProvider: 'openbao', previousRootKeyVersion: 1 });
      expect(Buffer.from(row.previousWrappedKey ?? []).equals(first.wrappedKey as Buffer)).toBe(
        true,
      );

      expect(await repos.workspaceKeys.dropPreviousWrappings(t.workspaceId)).toBe(1);
      expect(
        (await db.encryptionKey.findUniqueOrThrow({ where: { id: first.keyId } }))
          .previousWrappedKey,
      ).toBeNull();
      expect(await repos.workspaceKeys.dropPreviousWrappings(other.workspaceId)).toBe(0);
    });

    it('finds the workspaces whose old wrappings are due for removal', async () => {
      const mine = credential(t.workspaceId);
      await repos.workspaceKeyConfigs.addCredential(mine);
      const due = new Date(Date.now() - 1_000);
      await put(t.workspaceId, 'VAULT_TRANSIT', mine.id, due);
      await put(other.workspaceId, 'PLATFORM', null, new Date(Date.now() + 86_400_000));
      expect(await repos.workspaceKeyConfigs.previousWrappingsDue(new Date(), 10)).toEqual([
        t.workspaceId,
      ]);
      await repos.workspaceKeyConfigs.clearPreviousWrappingExpiry(t.workspaceId);
      expect(await repos.workspaceKeyConfigs.previousWrappingsDue(new Date(), 10)).toEqual([]);
    });
  });
});
