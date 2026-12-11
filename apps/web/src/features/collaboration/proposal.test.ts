import { secretChangeItemInputSchema } from '@envvault/shared';
import { describe, expect, it } from 'vitest';
import {
  proposalForCreate,
  proposalForDelete,
  proposalForRestore,
  proposalForUpdate,
} from './proposal';

const SECRET = { id: '0199f000-0000-7000-8000-000000000001', key: 'API_TOKEN', revision: 7 };
const VALUE = 'synthetic-proposal-value-1a2b';

describe('change proposals from the variable form', () => {
  it('turns a new variable into a CREATE item the API accepts', () => {
    const result = proposalForCreate({
      key: 'NEW_KEY',
      value: VALUE,
      type: 'SECRET',
      tags: [],
      isRequired: false,
      inheritable: false,
    });
    if (!result.ok) throw new Error(result.message);
    expect(result.proposal.title).toBe('Add NEW_KEY');
    expect(result.proposal.summary).not.toContain(VALUE);
    expect(secretChangeItemInputSchema.safeParse(result.proposal.item).success).toBe(true);
  });

  it('refuses to propose a new variable without a value', () => {
    expect(proposalForCreate({ key: 'NEW_KEY', type: 'SECRET', tags: [] })).toMatchObject({
      ok: false,
    });
  });

  it('turns a new value into an UPDATE bound to the revision that was read', () => {
    const result = proposalForUpdate(SECRET, { expectedRevision: 7, value: VALUE });
    if (!result.ok) throw new Error(result.message);
    expect(result.proposal.item).toEqual({
      operation: 'UPDATE',
      secretId: SECRET.id,
      expectedRevision: 7,
      value: VALUE,
    });
    expect(result.proposal.title).toBe('Update API_TOKEN');
    expect(result.proposal.summary).not.toContain(VALUE);
  });

  it('turns changed details into a METADATA patch', () => {
    const result = proposalForUpdate(SECRET, {
      expectedRevision: 7,
      description: null,
      isRequired: true,
    });
    if (!result.ok) throw new Error(result.message);
    expect(result.proposal.item).toEqual({
      operation: 'METADATA',
      secretId: SECRET.id,
      expectedRevision: 7,
      patch: { description: null, isRequired: true },
    });
    expect(secretChangeItemInputSchema.safeParse(result.proposal.item).success).toBe(true);
  });

  it('asks for a value and details to be proposed separately', () => {
    const result = proposalForUpdate(SECRET, { expectedRevision: 7, value: VALUE, key: 'RENAMED' });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(VALUE);
  });

  it('builds delete and restore items', () => {
    expect(proposalForDelete(SECRET).item).toEqual({
      operation: 'DELETE',
      secretId: SECRET.id,
      expectedRevision: 7,
    });
    expect(proposalForRestore(SECRET).item).toEqual({ operation: 'RESTORE', secretId: SECRET.id });
  });
});
