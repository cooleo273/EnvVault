import type { StoredWorkspaceKek, WorkspaceKekStore } from '@envvault/crypto';
import {
  createRepositories,
  type PrismaClient,
  withTransaction,
  type WorkspaceKeyRecord,
} from '@envvault/database';
import { KeyProviderUnavailableError } from '@envvault/crypto';

const fromRecord = (record: WorkspaceKeyRecord): StoredWorkspaceKek => ({
  workspaceId: record.workspaceId,
  keyId: record.keyId,
  keyVersion: record.keyVersion,
  wrapping: {
    providerId: record.rootProvider,
    keyId: record.rootKeyRef,
    keyVersion: record.rootKeyVersion,
    wrappedKey: Buffer.from(record.wrappedKey),
  },
});

/**
 * Wrapped workspace keys in PostgreSQL. The key provider is created before
 * the application and its database client, so the client is attached once
 * the application has one. Until then nothing can be read: that fails closed.
 */
export class DatabaseWorkspaceKeyStore implements WorkspaceKekStore {
  #db: PrismaClient | null = null;

  attach(db: PrismaClient): void {
    this.#db = db;
  }

  #client(): PrismaClient {
    if (!this.#db) throw new KeyProviderUnavailableError();
    return this.#db;
  }

  async active(workspaceId: string): Promise<StoredWorkspaceKek | null> {
    const record = await createRepositories(this.#client()).workspaceKeys.active(workspaceId);
    return record ? fromRecord(record) : null;
  }

  async find(reference: {
    workspaceId: string;
    keyId: string;
    keyVersion: number;
  }): Promise<StoredWorkspaceKek | null> {
    const record = await createRepositories(this.#client()).workspaceKeys.find(reference);
    return record ? fromRecord(record) : null;
  }

  async activate(kek: StoredWorkspaceKek, replaces: number | null): Promise<StoredWorkspaceKek> {
    const record = await withTransaction(this.#client(), (tx) =>
      createRepositories(tx).workspaceKeys.activate(
        {
          workspaceId: kek.workspaceId,
          keyId: kek.keyId,
          keyVersion: kek.keyVersion,
          wrappedKey: kek.wrapping.wrappedKey,
          rootProvider: kek.wrapping.providerId,
          rootKeyRef: kek.wrapping.keyId,
          rootKeyVersion: kek.wrapping.keyVersion,
        },
        replaces,
      ),
    );
    return fromRecord(record);
  }
}
