import { describe, expect, it } from 'vitest';
import {
  lifecyclePolicyInputSchema,
  providerConfigSchema,
  requestRotationInputSchema,
  rotationSchema,
  securityAlertSchema,
  updateDetectionRuleInputSchema,
  updateSecurityAlertInputSchema,
} from './lifecycle.js';

describe('lifecyclePolicyInputSchema', () => {
  it('defaults to a manual credential with no schedule, no expiry and no automation', () => {
    expect(lifecyclePolicyInputSchema.parse({})).toMatchObject({
      mode: 'MANUAL',
      autoRotate: false,
      requireApproval: false,
      expiresAt: null,
      rotationIntervalDays: null,
      warningDays: null,
      provider: null,
    });
  });

  it('allows automatic rotation only for a managed credential with something to schedule by', () => {
    const managed = { mode: 'MANAGED', provider: 'mock', autoRotate: true };
    expect(lifecyclePolicyInputSchema.safeParse(managed).success).toBe(false);
    expect(
      lifecyclePolicyInputSchema.safeParse({ ...managed, rotationIntervalDays: 30 }).success,
    ).toBe(true);
    expect(
      lifecyclePolicyInputSchema.safeParse({ ...managed, expiresAt: '2027-01-01T00:00:00.000Z' })
        .success,
    ).toBe(true);
    expect(
      lifecyclePolicyInputSchema.safeParse({
        mode: 'MANUAL',
        autoRotate: true,
        rotationIntervalDays: 30,
      }).success,
    ).toBe(false);
    expect(lifecyclePolicyInputSchema.safeParse({ mode: 'MANAGED' }).success).toBe(false);
  });

  it('orders and deduplicates thresholds and refuses unknown fields', () => {
    expect(lifecyclePolicyInputSchema.parse({ warningDays: [1, 30, 7, 30] }).warningDays).toEqual([
      30, 7, 1,
    ]);
    expect(lifecyclePolicyInputSchema.safeParse({ warningDays: [] }).success).toBe(false);
    expect(lifecyclePolicyInputSchema.safeParse({ warningDays: [0] }).success).toBe(false);
    expect(lifecyclePolicyInputSchema.safeParse({ value: 'x' }).success).toBe(false);
    expect(lifecyclePolicyInputSchema.safeParse({ ownerTeam: 'a\u0000b' }).success).toBe(false);
  });
});

describe('providerConfigSchema', () => {
  it('holds small flat settings and nothing nested', () => {
    expect(providerConfigSchema.safeParse({ ttlDays: 30, overlap: true }).success).toBe(true);
    expect(providerConfigSchema.safeParse({ nested: { url: 'http://x' } }).success).toBe(false);
    expect(providerConfigSchema.safeParse({ list: ['a'] }).success).toBe(false);
    expect(providerConfigSchema.safeParse({ 'bad-key': 1 }).success).toBe(false);
    expect(providerConfigSchema.safeParse({ long: 'x'.repeat(201) }).success).toBe(false);
    const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${String(i)}`, 1]));
    expect(providerConfigSchema.safeParse(many).success).toBe(false);
  });
});

describe('rotation requests', () => {
  it('accepts an empty request and refuses unknown fields', () => {
    expect(requestRotationInputSchema.parse({})).toMatchObject({
      acceptDowntime: false,
      reviewerIds: [],
    });
    expect(requestRotationInputSchema.safeParse({ skipApproval: true }).success).toBe(false);
    expect(requestRotationInputSchema.safeParse({ value: '' }).success).toBe(false);
  });

  it('has no field that could carry a value outward', () => {
    const keys = Object.keys(rotationSchema.shape);
    expect(keys).not.toContain('value');
    expect(keys.some((k) => /cipher|plaintext|token|secretValue/i.test(k))).toBe(false);
    expect(Object.keys(securityAlertSchema.shape.detail.shape).sort()).toEqual([
      'count',
      'daysLeft',
      'errorCode',
      'secretKey',
      'serviceIdentityId',
      'threshold',
      'windowMinutes',
    ]);
  });
});

describe('alert and rule updates', () => {
  it('needs a change, and only the two states a person can set', () => {
    expect(updateSecurityAlertInputSchema.safeParse({}).success).toBe(false);
    expect(updateSecurityAlertInputSchema.safeParse({ status: 'OPEN' }).success).toBe(false);
    expect(updateSecurityAlertInputSchema.safeParse({ status: 'RESOLVED' }).success).toBe(true);
    expect(updateSecurityAlertInputSchema.safeParse({ assigneeMembershipId: null }).success).toBe(
      true,
    );
  });

  it('bounds thresholds and windows', () => {
    const rule = { enabled: true, threshold: 5, windowMinutes: 15, severity: 'HIGH' };
    expect(updateDetectionRuleInputSchema.safeParse(rule).success).toBe(true);
    expect(updateDetectionRuleInputSchema.safeParse({ ...rule, threshold: 0 }).success).toBe(false);
    expect(updateDetectionRuleInputSchema.safeParse({ ...rule, windowMinutes: 1441 }).success).toBe(
      false,
    );
    expect(updateDetectionRuleInputSchema.safeParse({ ...rule, actions: ['x'] }).success).toBe(
      false,
    );
  });
});
