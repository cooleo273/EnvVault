import { describe, expect, it } from 'vitest';
import {
  isProductionTarget,
  policyHash,
  policyIsActive,
  requiredApprovals,
  targetLabel,
} from './sync-gates.js';

const facts = {
  ruleId: 'rule',
  integrationConnectionId: 'connection',
  mappingId: 'mapping',
  environmentId: 'environment',
  target: 'Production',
  trigger: 'SCHEDULE' as const,
  intervalMinutes: 60,
};

describe('requiredApprovals', () => {
  const base = {
    automated: true,
    isProtected: false,
    configuredApprovals: 0,
    production: false,
    policyActive: false,
  };

  it('asks nothing of automation on an ordinary target', () => {
    expect(requiredApprovals(base)).toBe(0);
  });

  it('asks a reviewer of automation on a protected target even when none is configured', () => {
    expect(requiredApprovals({ ...base, isProtected: true })).toBe(1);
  });

  it('asks a reviewer of automation on Production', () => {
    expect(requiredApprovals({ ...base, production: true })).toBe(1);
  });

  it('honours a higher configured count', () => {
    expect(requiredApprovals({ ...base, isProtected: true, configuredApprovals: 2 })).toBe(2);
  });

  it('lets an active policy stand in for the reviewer', () => {
    expect(requiredApprovals({ ...base, production: true, policyActive: true })).toBe(0);
  });

  it('requires independent review for manual sync on sensitive targets', () => {
    const person = { ...base, automated: false, isProtected: true };
    expect(requiredApprovals(person)).toBe(1);
    expect(requiredApprovals({ ...person, configuredApprovals: 2 })).toBe(2);
    expect(requiredApprovals({ ...base, automated: false, production: true })).toBe(1);
    expect(requiredApprovals({ ...person, policyActive: true })).toBe(1);
    expect(requiredApprovals({ ...base, automated: false })).toBe(0);
  });
});

describe('policyHash', () => {
  it('changes with anything the policy approved', () => {
    const original = policyHash(facts);
    expect(policyHash({ ...facts })).toBe(original);
    expect(policyHash({ ...facts, mappingId: 'other' })).not.toBe(original);
    expect(policyHash({ ...facts, environmentId: 'other' })).not.toBe(original);
    expect(policyHash({ ...facts, target: 'Preview' })).not.toBe(original);
    expect(policyHash({ ...facts, trigger: 'SECRET_UPDATE' })).not.toBe(original);
    expect(policyHash({ ...facts, intervalMinutes: 15 })).not.toBe(original);
  });

  it('is only active while unexpired and matching', () => {
    const hash = policyHash(facts);
    const now = new Date('2026-11-01T00:00:00Z');
    const later = new Date('2026-11-02T00:00:00Z');
    const rule = { policyHash: hash, policyExpiresAt: later };
    expect(policyIsActive(rule, hash, now)).toBe(true);
    expect(policyIsActive(rule, 'other', now)).toBe(false);
    expect(policyIsActive(rule, hash, later)).toBe(false);
    expect(policyIsActive({ policyHash: null, policyExpiresAt: null }, hash, now)).toBe(false);
  });
});

describe('targets', () => {
  const target = {
    target: 'CUSTOM' as const,
    gitBranch: null,
    customEnvironmentSlug: 'production',
  };

  it('treats a custom production environment as Production', () => {
    expect(isProductionTarget(target)).toBe(true);
    expect(isProductionTarget({ ...target, customEnvironmentSlug: 'qa' })).toBe(false);
  });

  it('labels targets', () => {
    expect(targetLabel(target)).toBe('Custom: production');
    expect(targetLabel({ target: 'PREVIEW', gitBranch: 'main', customEnvironmentSlug: null })).toBe(
      'Preview (main)',
    );
  });
});
