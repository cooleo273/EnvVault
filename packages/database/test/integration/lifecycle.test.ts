import { randomUUID } from 'node:crypto';
import {
  lifecycleHealth,
  lifecycleStatus,
  lifecycleWorkflow,
  LIFECYCLE_DEFAULTS,
  type RotationStatus,
} from '@envvault/shared';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createRepositories } from '../../src/repositories/index.js';
import {
  createAuthorizedEnvironmentScope,
  createAuthorizedWorkspaceScope,
} from '../../src/scope.js';
import {
  createSecret,
  createTenant,
  disconnectTestDb,
  expectTriggerRejection,
  expectViolation,
  fakeEnvelope,
  type Tenant,
  testDb,
  truncateAll,
} from './helpers.js';

const db = testDb();
const repos = createRepositories(db);
const DAY = 86_400_000;
const NOW = new Date('2026-06-01T12:00:00.000Z');

describe('credential lifecycle, rotations and security alerts', () => {
  let t: Tenant;
  let other: Tenant;
  let secretId: string;

  beforeEach(async () => {
    await truncateAll(db);
    t = await createTenant(db, 'life');
    other = await createTenant(db, 'life-other');
    secretId = (await createSecret(db, t)).id;
  });

  afterAll(disconnectTestDb);

  const scope = () => createAuthorizedEnvironmentScope(t.workspaceId, t.projectId, t.developmentId);

  const policy = (data: object = {}, secret = secretId) =>
    db.secretRotationPolicy.create({
      data: { workspaceId: t.workspaceId, secretId: secret, createdById: t.userId, ...data },
    });

  const rotation = (data: object = {}, secret = secretId) =>
    db.credentialRotation.create({
      data: {
        workspaceId: t.workspaceId,
        projectId: t.projectId,
        environmentId: t.developmentId,
        secretId: secret,
        requestedById: t.userId,
        trigger: 'MANUAL',
        mode: 'MANUAL',
        ...data,
      },
    });

  const move = (id: string, data: object) =>
    db.credentialRotation.update({ where: { id }, data: data as never });

  const running = { status: 'RUNNING', leaseOwner: 'w1', leaseExpiresAt: new Date() };

  describe('policies', () => {
    it('start with automation off, no expiry and no interval', async () => {
      const created = await policy();
      expect(created).toMatchObject({
        autoRotate: false,
        requireApproval: false,
        mode: 'MANUAL',
        expiresAt: null,
        expirySource: null,
        intervalDays: null,
        nextRotationAt: null,
        warningDays: [],
      });
    });

    it('refuse automation for a manual credential and an expiry without a source', async () => {
      await expectViolation(
        policy({ autoRotate: true }),
        'check',
        'secret_rotation_policies_auto_rotate_chk',
      );
      await expectViolation(
        policy({ expiresAt: NOW }),
        'check',
        'secret_rotation_policies_expiry_source_chk',
      );
      await expectViolation(
        policy({ expirySource: 'MANUAL' }),
        'check',
        'secret_rotation_policies_expiry_source_chk',
      );
      await expectViolation(
        policy({ mode: 'MANAGED' }),
        'check',
        'secret_rotation_policies_provider_chk',
      );
      await expectViolation(
        policy({ warningDays: [0] }),
        'check',
        'secret_rotation_policies_warning_days_chk',
      );
      await expectViolation(
        policy({ graceHours: 721 }),
        'check',
        'secret_rotation_policies_grace_chk',
      );
      await policy({ mode: 'MANAGED', provider: 'mock', autoRotate: true, intervalDays: 30 });
    });

    it('forget which warnings were sent when the expiry changes', async () => {
      const data = {
        category: 'API_KEY' as const,
        ownerUserId: null,
        ownerTeam: null,
        expiresAt: new Date(NOW.getTime() + 10 * DAY),
        expirySource: 'MANUAL' as const,
        intervalDays: null,
        warningDays: [],
        graceHours: 0,
        requireApproval: false,
        autoRotate: false,
        mode: 'MANUAL' as const,
        provider: null,
        providerConfig: {},
        notifyUserIds: [],
        escalateAfterHours: null,
        syncMappingIds: [],
        nextRotationAt: null,
      };
      const created = await repos.lifecycle.upsertPolicy(scope(), secretId, data, t.userId);
      await repos.lifecycle.markWarned(created.id, [30, 14]);
      expect(await repos.lifecycle.markExpiredNotified(created.id, NOW)).toBe(true);
      expect(await repos.lifecycle.markExpiredNotified(created.id, NOW)).toBe(false);

      const same = await repos.lifecycle.upsertPolicy(scope(), secretId, data, t.userId);
      expect(same.warnedDays).toEqual([30, 14]);
      const moved = await repos.lifecycle.upsertPolicy(
        scope(),
        secretId,
        { ...data, expiresAt: new Date(NOW.getTime() + 40 * DAY) },
        t.userId,
      );
      expect(moved.warnedDays).toEqual([]);
      const row = await db.secretRotationPolicy.findUniqueOrThrow({ where: { id: moved.id } });
      expect(row.expiredNotifiedAt).toBeNull();
    });

    it('are read only through their own tenant and environment', async () => {
      await policy();
      expect(await repos.lifecycle.policy(scope(), secretId)).not.toBeNull();
      const foreign = createAuthorizedEnvironmentScope(
        other.workspaceId,
        other.projectId,
        other.developmentId,
      );
      expect(await repos.lifecycle.policy(foreign, secretId)).toBeNull();
      const sibling = createAuthorizedEnvironmentScope(t.workspaceId, t.projectId, t.productionId);
      expect(await repos.lifecycle.policy(sibling, secretId)).toBeNull();
    });
  });

  describe('status in SQL', () => {
    it('matches the shared calculation for every combination that matters', async () => {
      const cases: {
        key: string;
        expiresIn: number | null;
        warningDays: number[];
        active: RotationStatus | null;
        last: { status: RotationStatus; errorCode: string | null } | null;
        revoked: boolean;
      }[] = [
        {
          key: 'UNKNOWN_DATE',
          expiresIn: null,
          warningDays: [],
          active: null,
          last: null,
          revoked: false,
        },
        { key: 'FAR', expiresIn: 200, warningDays: [], active: null, last: null, revoked: false },
        { key: 'NEAR', expiresIn: 20, warningDays: [], active: null, last: null, revoked: false },
        {
          key: 'NEAR_NARROW',
          expiresIn: 20,
          warningDays: [7, 1],
          active: null,
          last: null,
          revoked: false,
        },
        { key: 'PAST', expiresIn: -1, warningDays: [], active: null, last: null, revoked: false },
        {
          key: 'PENDING',
          expiresIn: -1,
          warningDays: [],
          active: 'AWAITING_APPROVAL',
          last: null,
          revoked: false,
        },
        {
          key: 'QUEUED',
          expiresIn: null,
          warningDays: [],
          active: 'QUEUED',
          last: null,
          revoked: false,
        },
        {
          key: 'ATTENTION',
          expiresIn: 200,
          warningDays: [],
          active: 'NEEDS_ATTENTION',
          last: null,
          revoked: false,
        },
        {
          key: 'INVALID',
          expiresIn: 200,
          warningDays: [],
          active: null,
          last: { status: 'FAILED', errorCode: 'ROTATION_VALIDATION_FAILED' },
          revoked: false,
        },
        {
          key: 'FAILED',
          expiresIn: null,
          warningDays: [],
          active: null,
          last: { status: 'FAILED', errorCode: 'ROTATION_PROVIDER_FAILED' },
          revoked: false,
        },
        {
          key: 'DONE',
          expiresIn: 20,
          warningDays: [],
          active: null,
          last: { status: 'SUCCEEDED', errorCode: null },
          revoked: false,
        },
        {
          key: 'REVOKED',
          expiresIn: 200,
          warningDays: [],
          active: 'QUEUED',
          last: null,
          revoked: true,
        },
      ];
      const expected = new Map<string, string>();
      for (const c of cases) {
        const secret = await createSecret(db, t, c.key);
        const expiresAt = c.expiresIn === null ? null : new Date(NOW.getTime() + c.expiresIn * DAY);
        await policy(
          {
            expiresAt,
            expirySource: expiresAt ? 'MANUAL' : null,
            warningDays: c.warningDays,
            revokedAt: c.revoked ? NOW : null,
          },
          secret.id,
        );
        if (c.last) {
          await rotation(
            {
              status: c.last.status,
              errorCode: c.last.errorCode,
              finishedAt: NOW,
              step: c.last.status === 'SUCCEEDED' ? 'COMPLETE' : 'VALIDATE',
            },
            secret.id,
          );
        }
        if (c.active) await rotation({ status: c.active }, secret.id);
        const health = lifecycleHealth(
          {
            expiresAt,
            warningDays: c.warningDays.length > 0 ? c.warningDays : LIFECYCLE_DEFAULTS.warningDays,
          },
          NOW,
        );
        const workflow = lifecycleWorkflow({
          revoked: c.revoked,
          active: c.active,
          lastFinished: c.last,
        });
        expected.set(c.key, lifecycleStatus(health, workflow));
      }
      const { items, total } = await repos.lifecycle.entries(
        createAuthorizedWorkspaceScope(t.workspaceId),
        { environmentIds: [t.developmentId], managedOnly: true },
        { skip: 0, take: 50 },
        NOW,
      );
      expect(total).toBe(cases.length);
      expect(new Map(items.map((i) => [i.key, i.status]))).toEqual(expected);
      expect(expected.get('UNKNOWN_DATE')).toBe('UNKNOWN');
      expect(expected.get('NEAR')).toBe('EXPIRING_SOON');
      expect(expected.get('NEAR_NARROW')).toBe('ACTIVE');
    });

    it('lists nothing outside the environments it was given', async () => {
      await policy();
      const workspace = createAuthorizedWorkspaceScope(t.workspaceId);
      const page = { skip: 0, take: 10 };
      const none = await repos.lifecycle.entries(
        workspace,
        { environmentIds: [], managedOnly: false },
        page,
        NOW,
      );
      expect(none).toMatchObject({ total: 0, items: [] });
      const wrong = await repos.lifecycle.entries(
        workspace,
        { environmentIds: [other.developmentId, t.productionId], managedOnly: false },
        page,
        NOW,
      );
      expect(wrong.total).toBe(0);
      const foreign = await repos.lifecycle.entries(
        createAuthorizedWorkspaceScope(other.workspaceId),
        { environmentIds: [t.developmentId], managedOnly: false },
        page,
        NOW,
      );
      expect(foreign.total).toBe(0);
    });
  });

  describe('rotations', () => {
    it('allow one active rotation per credential', async () => {
      const first = await rotation();
      await expectViolation(rotation(), 'unique', 'credential_rotations_active_key');
      await expectViolation(
        rotation({ status: 'AWAITING_APPROVAL' }),
        'unique',
        'credential_rotations_active_key',
      );
      await move(first.id, { status: 'CANCELLED', finishedAt: NOW });
      const second = await rotation();
      await move(second.id, running);
      await move(second.id, { status: 'NEEDS_ATTENTION' });
      await expectViolation(rotation(), 'unique', 'credential_rotations_active_key');
    });

    it('accept a scheduling slot once per workspace', async () => {
      const row = {
        id: randomUUID(),
        workspaceId: t.workspaceId,
        projectId: t.projectId,
        environmentId: t.developmentId,
        secretId,
        status: 'QUEUED' as const,
        trigger: 'SCHEDULED' as const,
        mode: 'MANAGED' as const,
        provider: 'mock',
        reason: null,
        requestedById: t.userId,
        maxAttempts: 5,
        idempotencyKey: `scheduled:${secretId}:2026-06-01`,
        syncMappingIds: [],
        acceptDowntime: false,
        previousVersionId: null,
        previousVersionNumber: null,
      };
      expect(await repos.rotations.createIfAbsent(row)).toBe(true);
      expect(await repos.rotations.createIfAbsent({ ...row, id: randomUUID() })).toBe(false);
      await db.credentialRotation.update({
        where: { id: row.id },
        data: { status: 'CANCELLED', finishedAt: NOW },
      });
      // The slot stays used after its rotation ended.
      expect(await repos.rotations.createIfAbsent({ ...row, id: randomUUID() })).toBe(false);
      expect(await db.credentialRotation.count()).toBe(1);
    });

    it('refuse to run without approval, to reopen a finished rotation and to step backwards', async () => {
      const waiting = await rotation({ status: 'AWAITING_APPROVAL' });
      await expectTriggerRejection(move(waiting.id, running), /cannot move from AWAITING_APPROVAL/);
      await move(waiting.id, { status: 'QUEUED' });
      await expectViolation(
        move(waiting.id, { status: 'RUNNING' }),
        'check',
        'credential_rotations_lease_chk',
      );
      await move(waiting.id, { ...running, step: 'VALIDATE' });
      await expectTriggerRejection(move(waiting.id, { step: 'CREATE' }), /cannot move back/);
      await move(waiting.id, { status: 'SUCCEEDED', step: 'COMPLETE', finishedAt: NOW });
      for (const status of ['QUEUED', 'RUNNING', 'FAILED', 'CANCELLED']) {
        await expectTriggerRejection(move(waiting.id, { status }), /cannot move from SUCCEEDED/);
      }
    });

    it('let an uncertain rotation only be closed', async () => {
      const r = await rotation();
      await move(r.id, running);
      await move(r.id, { status: 'NEEDS_ATTENTION' });
      await expectTriggerRejection(move(r.id, running), /cannot move from NEEDS_ATTENTION/);
      await expectTriggerRejection(
        move(r.id, { status: 'QUEUED' }),
        /cannot move from NEEDS_ATTENTION/,
      );
      await move(r.id, { status: 'FAILED', finishedAt: NOW });
    });

    it('never keep a staged replacement on a rotation that ended without storing it', async () => {
      const staged = {
        stagedVersionId: randomUUID(),
        ...fakeEnvelope(),
        algorithm: 'AES_256_GCM',
        envelopeVersion: 1,
        encryptionKeyId: t.encryptionKeyId,
        kmsKeyVersion: '1',
      };
      const r = await rotation(staged);
      await expectViolation(
        rotation({ ciphertext: staged.ciphertext }, (await createSecret(db, t, 'HALF')).id),
        'check',
        'credential_rotations_envelope_complete_chk',
      );
      expect(
        await repos.rotations.claim({ workerId: 'w1', now: new Date(), leaseSeconds: 60 }),
      ).toBe(r.id);
      await expectViolation(
        move(r.id, { status: 'FAILED', finishedAt: NOW }),
        'check',
        'credential_rotations_staged_cleared_chk',
      );
      expect(
        await repos.rotations.finish(r.id, 'w1', 1, {
          status: 'FAILED',
          attemptStatus: 'FAILED',
          errorCode: 'ROTATION_PROVIDER_FAILED',
          errorMessage: 'refused',
          now: NOW,
        }),
      ).toBe(true);
      const ended = await db.credentialRotation.findUniqueOrThrow({ where: { id: r.id } });
      expect(ended).toMatchObject({
        ciphertext: null,
        encryptedDataKey: null,
        kmsKeyVersion: null,
      });
    });

    it('hand a queued rotation to exactly one of several workers', async () => {
      const r = await rotation();
      const claims = await Promise.all(
        ['w1', 'w2', 'w3', 'w4'].map((workerId) =>
          repos.rotations.claim({ workerId, now: new Date(), leaseSeconds: 60 }),
        ),
      );
      expect(claims.filter((id) => id === r.id)).toHaveLength(1);
      expect(claims.filter((id) => id === null)).toHaveLength(3);
      const claimed = await db.credentialRotation.findUniqueOrThrow({ where: { id: r.id } });
      expect(claimed).toMatchObject({ status: 'RUNNING', attempt: 1 });
      expect(await db.credentialRotationAttempt.count({ where: { rotationId: r.id } })).toBe(1);

      // The holder that lost its lease cannot write the outcome.
      const loser = ['w1', 'w2', 'w3', 'w4'].find((w) => w !== claimed.leaseOwner) ?? '';
      expect(
        await repos.rotations.finish(r.id, loser, 1, {
          status: 'SUCCEEDED',
          attemptStatus: 'SUCCEEDED',
          errorCode: null,
          errorMessage: null,
          now: new Date(),
        }),
      ).toBe(false);
      expect(await repos.rotations.heartbeat(r.id, loser, new Date(), 60)).toBeNull();
    });

    it('do not claim what waits for approval or is scheduled for later', async () => {
      await rotation({ status: 'AWAITING_APPROVAL' });
      const later = await createSecret(db, t, 'LATER');
      await rotation({ scheduledAt: new Date(NOW.getTime() + DAY) }, later.id);
      expect(
        await repos.rotations.claim({ workerId: 'w1', now: NOW, leaseSeconds: 60 }),
      ).toBeNull();
      expect(
        await repos.rotations.claim({
          workerId: 'w1',
          now: new Date(NOW.getTime() + 2 * DAY),
          leaseSeconds: 60,
        }),
      ).not.toBeNull();
    });

    it('keep their identity', async () => {
      const r = await rotation();
      const elsewhere = await createSecret(db, t, 'ELSEWHERE');
      await expectTriggerRejection(move(r.id, { secretId: elsewhere.id }), /immutable/);
      await expectTriggerRejection(move(r.id, { trigger: 'SCHEDULED' }), /immutable/);
    });
  });

  describe('security alerts', () => {
    const alert = (dedupeKey: string, workspaceId = t.workspaceId) => ({
      id: randomUUID(),
      workspaceId,
      type: 'access.repeated_denials',
      kind: 'SIGNAL' as const,
      severity: 'MEDIUM' as const,
      title: 'Repeated denied access',
      detail: { count: 16, threshold: 15, windowMinutes: 15 },
      dedupeKey,
      now: NOW,
    });

    it('are raised once per key and tenant', async () => {
      const first = await repos.securityAlerts.raise(alert('k1'), false);
      const again = await repos.securityAlerts.raise(alert('k1'), true);
      expect(first.created).toBe(true);
      expect(again).toMatchObject({ id: first.id, created: false });
      expect(
        (await repos.securityAlerts.raise(alert('k1', other.workspaceId), false)).created,
      ).toBe(true);
      expect(await db.securityAlert.count()).toBe(2);
      const stored = await db.securityAlert.findUniqueOrThrow({ where: { id: first.id } });
      expect(stored.occurrences).toBe(2);
    });

    it('are invisible to another tenant', async () => {
      const { id } = await repos.securityAlerts.raise(alert('k1'), false);
      const foreign = createAuthorizedWorkspaceScope(other.workspaceId);
      expect(await repos.securityAlerts.get(foreign, id)).toBeNull();
      expect(await repos.securityAlerts.resolve(foreign, id, other.userId, NOW)).toBe(false);
      expect(await repos.securityAlerts.assign(foreign, id, other.userId)).toBe(false);
      expect((await repos.securityAlerts.list(foreign, {}, { skip: 0, take: 10 })).total).toBe(0);
    });

    it('do not reopen once resolved, and need their timestamps', async () => {
      const { id } = await repos.securityAlerts.raise(alert('k1'), false);
      const mine = createAuthorizedWorkspaceScope(t.workspaceId);
      await expectViolation(
        db.securityAlert.update({ where: { id }, data: { status: 'RESOLVED' } }),
        'check',
        'security_alerts_resolved_chk',
      );
      expect(await repos.securityAlerts.resolve(mine, id, t.userId, NOW)).toBe(true);
      expect(await repos.securityAlerts.resolve(mine, id, t.userId, NOW)).toBe(false);
      await expectTriggerRejection(
        db.securityAlert.update({ where: { id }, data: { status: 'OPEN', resolvedAt: null } }),
        /cannot move from RESOLVED/,
      );
      // A repeat of the same pattern does not reopen it either.
      expect((await repos.securityAlerts.raise(alert('k1'), true)).created).toBe(false);
      expect((await db.securityAlert.findUniqueOrThrow({ where: { id } })).status).toBe('RESOLVED');
    });

    it('refuse detail that is not a flat object and thresholds out of range', async () => {
      await expectViolation(
        db.securityAlert.create({
          data: { ...alert('k2'), now: undefined, detail: ['a'] } as never,
        }),
        'check',
        'security_alerts_detail_chk',
      );
      await expectViolation(
        db.securityDetectionRule.create({
          data: {
            workspaceId: t.workspaceId,
            key: 'access.repeated_denials',
            threshold: 0,
            windowMinutes: 15,
            severity: 'LOW',
          },
        }),
        'check',
        'security_detection_rules_threshold_chk',
      );
    });
  });
});
