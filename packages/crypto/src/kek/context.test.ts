import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CryptoInputError } from '../errors.js';
import { encodeProviderContext, workspaceKekContext } from './context.js';

const reference = { workspaceId: randomUUID(), keyId: randomUUID(), keyVersion: 1 };
const bytes = (r: typeof reference) => encodeProviderContext(workspaceKekContext(r));

describe('workspace key context', () => {
  it('is the same bytes for the same reference and different for any other', () => {
    expect(bytes(reference).equals(bytes({ ...reference }))).toBe(true);
    for (const other of [
      { ...reference, workspaceId: randomUUID() },
      { ...reference, keyId: randomUUID() },
      { ...reference, keyVersion: 2 },
    ]) {
      expect(bytes(other).equals(bytes(reference))).toBe(false);
    }
  });

  it('carries its own domain, so it is never the context of a data key wrap', () => {
    const text = bytes(reference).toString('latin1');
    expect(text).toContain('envvault/workspace-kek-wrap');
    expect(text).toContain('workspace-kek');
    expect(text).not.toContain('envvault/data-key-wrap');
  });

  it('refuses ids that are not canonical and versions that are not positive integers', () => {
    for (const bad of [
      { ...reference, workspaceId: reference.workspaceId.toUpperCase() },
      { ...reference, keyId: 'not-a-uuid' },
      { ...reference, keyVersion: 0 },
      { ...reference, keyVersion: 1.5 },
      { ...reference, keyVersion: Number.NaN },
    ]) {
      expect(() => workspaceKekContext(bad)).toThrow(CryptoInputError);
    }
  });
});
