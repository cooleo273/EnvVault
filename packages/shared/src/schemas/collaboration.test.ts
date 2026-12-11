import { describe, expect, it } from 'vitest';
import {
  COLLABORATION_LIMITS,
  createChangeRequestInputSchema,
  createCommentInputSchema,
  createSecretShareInputSchema,
  secretShareSchema,
  shareTokenInputSchema,
} from './collaboration.js';

const ID = '0197a000-0000-7000-8000-000000000001';

describe('change request input', () => {
  const base = { kind: 'SECRET_CHANGE', title: 'Rotate' };

  it('accepts a create and refuses an empty proposal', () => {
    const item = { operation: 'CREATE', key: 'API_KEY', value: 'synthetic' };
    expect(createChangeRequestInputSchema.safeParse({ ...base, items: [item] }).success).toBe(true);
    expect(createChangeRequestInputSchema.safeParse({ ...base, items: [] }).success).toBe(false);
  });

  it('refuses unknown fields, so a caller cannot set status or approvals', () => {
    const item = { operation: 'CREATE', key: 'API_KEY', value: 'synthetic' };
    for (const extra of [{ status: 'APPROVED' }, { requiredApprovals: 0 }, { requesterId: ID }]) {
      const result = createChangeRequestInputSchema.safeParse({ ...base, items: [item], ...extra });
      expect(result.success).toBe(false);
    }
  });

  it('cannot be created as an access grant through the general route', () => {
    const result = createChangeRequestInputSchema.safeParse({ kind: 'ACCESS_GRANT', title: 'x' });
    expect(result.success).toBe(false);
  });

  it('needs the expected revision to update or delete', () => {
    for (const operation of ['UPDATE', 'DELETE']) {
      const item = { operation, secretId: ID, value: 'synthetic' };
      const result = createChangeRequestInputSchema.safeParse({ ...base, items: [item] });
      expect(result.success).toBe(false);
    }
  });
});

describe('comment input', () => {
  it('bounds the body', () => {
    const tooLong = 'a'.repeat(COLLABORATION_LIMITS.commentMaxLength + 1);
    expect(createCommentInputSchema.safeParse({ body: 'Fine.' }).success).toBe(true);
    expect(createCommentInputSchema.safeParse({ body: tooLong }).success).toBe(false);
    expect(createCommentInputSchema.safeParse({ body: '   ' }).success).toBe(false);
  });
});

describe('secret share input', () => {
  it('defaults to one retrieval by a named, signed in recipient', () => {
    const parsed = createSecretShareInputSchema.parse({
      recipientMembershipId: ID,
      expiresInMinutes: 30,
    });
    expect(parsed).toMatchObject({
      mode: 'RECIPIENT',
      maxRetrievals: 1,
      requireAuthentication: true,
    });
  });

  it('needs a recipient in recipient mode and none in link mode', () => {
    expect(createSecretShareInputSchema.safeParse({ expiresInMinutes: 30 }).success).toBe(false);
    const link = { mode: 'LINK', recipientMembershipId: ID, expiresInMinutes: 30 };
    expect(createSecretShareInputSchema.safeParse(link).success).toBe(false);
  });

  it('bounds lifetime and retrievals', () => {
    const base = { recipientMembershipId: ID };
    for (const expiresInMinutes of [0, COLLABORATION_LIMITS.shareMaxMinutes + 1]) {
      const result = createSecretShareInputSchema.safeParse({ ...base, expiresInMinutes });
      expect(result.success).toBe(false);
    }
    const many = {
      ...base,
      expiresInMinutes: 30,
      maxRetrievals: COLLABORATION_LIMITS.shareMaxRetrievals + 1,
    };
    expect(createSecretShareInputSchema.safeParse(many).success).toBe(false);
  });

  it('holds an anonymous link to the shorter limits', () => {
    const anonymous = { mode: 'LINK', requireAuthentication: false, confirmAnonymous: true };
    const long = { ...anonymous, expiresInMinutes: COLLABORATION_LIMITS.linkShareMaxMinutes + 1 };
    const often = {
      ...anonymous,
      expiresInMinutes: 30,
      maxRetrievals: COLLABORATION_LIMITS.linkShareMaxRetrievals + 1,
    };
    expect(createSecretShareInputSchema.safeParse(long).success).toBe(false);
    expect(createSecretShareInputSchema.safeParse(often).success).toBe(false);
    expect(
      createSecretShareInputSchema.safeParse({ ...anonymous, expiresInMinutes: 30 }).success,
    ).toBe(true);
  });

  it('accepts only the token shape the server issues', () => {
    expect(shareTokenInputSchema.safeParse({ token: `evs_${'A'.repeat(43)}` }).success).toBe(true);
    for (const token of ['', 'evs_short', `evv_${'A'.repeat(43)}`, `evs_${'A'.repeat(42)}/`]) {
      expect(shareTokenInputSchema.safeParse({ token }).success).toBe(false);
    }
  });

  it('describes a share without a value, token or digest', () => {
    const fields = Object.keys(secretShareSchema.shape);
    for (const banned of ['value', 'token', 'tokenDigest', 'ciphertext']) {
      expect(fields).not.toContain(banned);
    }
  });
});
