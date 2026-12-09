import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createRepositories } from '../../src/repositories/index.js';
import { withTransaction } from '../../src/transaction.js';
import {
  createSecret,
  createTenant,
  disconnectTestDb,
  expectTriggerRejection,
  expectViolation,
  fakeEnvelope,
  role,
  type Tenant,
  testDb,
  truncateAll,
  userData,
} from './helpers.js';

const db = testDb();
const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);
const HOUR = 3_600_000;

describe('approvals and collaboration constraints', () => {
  let t: Tenant;
  let reviewerId: string;
  let memberId: string;

  beforeEach(async () => {
    await truncateAll(db);
    t = await createTenant(db, 'collab');
    reviewerId = (await db.user.create({ data: userData('reviewer@example.test') })).id;
    const membership = await db.workspaceMembership.create({
      data: { workspaceId: t.workspaceId, userId: reviewerId, roleId: role(t, 'member') },
    });
    memberId = membership.id;
  });

  afterAll(disconnectTestDb);

  const request = (data: object = {}) =>
    db.changeRequest.create({
      data: {
        workspaceId: t.workspaceId,
        projectId: t.projectId,
        environmentId: t.productionId,
        title: 'Rotate payment key',
        requiredApprovals: 2,
        requestedById: t.userId,
        proposalDigest: DIGEST,
        ...data,
      },
    });

  const move = (id: string, status: string, data: object = {}) =>
    db.changeRequest.update({ where: { id }, data: { status: status as never, ...data } });

  const approval = (changeRequestId: string, data: object = {}) =>
    db.changeApproval.create({
      data: {
        workspaceId: t.workspaceId,
        changeRequestId,
        reviewerId,
        decision: 'APPROVED',
        revision: 1,
        proposalDigest: DIGEST,
        ...data,
      },
    });

  describe('change request lifecycle', () => {
    it('refuses to skip review, to run twice and to reopen a finished request', async () => {
      const r = await request();
      await expectTriggerRejection(move(r.id, 'EXECUTING'), /cannot move from PENDING_REVIEW/);
      await expectTriggerRejection(move(r.id, 'APPLIED'), /cannot move from PENDING_REVIEW/);
      await move(r.id, 'APPROVED');
      await move(r.id, 'EXECUTING');
      await move(r.id, 'APPLIED', { appliedById: reviewerId, appliedAt: new Date() });
      for (const status of ['EXECUTING', 'PENDING_REVIEW', 'APPROVED', 'FAILED']) {
        await expectTriggerRejection(move(r.id, status), /cannot move from APPLIED/);
      }
    });

    it('keeps the kind of a request and the shape of its digest', async () => {
      const r = await request();
      await expectTriggerRejection(
        db.changeRequest.update({ where: { id: r.id }, data: { kind: 'ACCESS_GRANT' } }),
        /kind is immutable/,
      );
      await expectViolation(
        request({ proposalDigest: 'not-a-digest' }),
        'check',
        'change_requests_digest_chk',
      );
      await expectViolation(request({ revision: 0 }), 'check', 'change_requests_revision_chk');
    });

    it('lets only a workspace key change go without a project and an environment', async () => {
      const workspaceRequest = (data: object = {}) =>
        db.changeRequest.create({
          data: {
            workspaceId: t.workspaceId,
            title: 'Change the workspace key',
            kind: 'WORKSPACE_KEY_CHANGE',
            requiredApprovals: 1,
            requestedById: t.userId,
            proposalDigest: DIGEST,
            ...data,
          },
        });
      const stored = await workspaceRequest();
      expect(stored).toMatchObject({ projectId: null, environmentId: null, executeAfter: null });
      // The workspace kind never names an environment, and every other kind always does.
      await expectViolation(
        workspaceRequest({ projectId: t.projectId, environmentId: t.productionId }),
        'check',
        'change_requests_scope_chk',
      );
      for (const kind of ['SECRET_CHANGE', 'SNAPSHOT_RESTORE', 'ACCESS_GRANT', 'SECRET_ROTATION']) {
        await expectViolation(workspaceRequest({ kind }), 'check', 'change_requests_scope_chk');
      }
      await expectViolation(
        request({ projectId: t.projectId, environmentId: null }),
        'check',
        'change_requests_scope_chk',
      );
      // It still belongs to a workspace that exists.
      await expectViolation(
        workspaceRequest({ workspaceId: '00000000-0000-7000-8000-000000000000' }),
        'foreign_key',
      );
    });

    it('lets only a workspace request with no required approval wait out a delay', async () => {
      const soon = new Date(Date.now() + HOUR);
      const delayed = (data: object) =>
        db.changeRequest.create({
          data: {
            workspaceId: t.workspaceId,
            title: 'Change the workspace key',
            kind: 'WORKSPACE_KEY_CHANGE',
            requiredApprovals: 0,
            requestedById: t.userId,
            proposalDigest: DIGEST,
            executeAfter: soon,
            ...data,
          },
        });
      await expect(delayed({})).resolves.toBeDefined();
      await expectViolation(
        delayed({ requiredApprovals: 1 }),
        'check',
        'change_requests_delay_chk',
      );
      await expectViolation(request({ executeAfter: soon }), 'check', 'change_requests_delay_chk');
    });

    it('keeps the two shapes apart when rows are read', async () => {
      const repos = createRepositories(db);
      const own = await db.changeRequest.create({
        data: {
          workspaceId: t.workspaceId,
          title: 'Change the workspace key',
          kind: 'WORKSPACE_KEY_CHANGE',
          requiredApprovals: 1,
          requestedById: t.userId,
          proposalDigest: DIGEST,
        },
      });
      const usual = await request();
      // Code written for requests about an environment never meets the workspace kind.
      expect(await repos.changeRequests.get(t.workspaceId, own.id)).toBeNull();
      expect((await repos.changeRequests.get(t.workspaceId, usual.id))?.environment.id).toBe(
        t.productionId,
      );
      expect(await repos.changeRequests.getWorkspaceRequest(t.workspaceId, usual.id)).toBeNull();
      expect(await repos.changeRequests.getWorkspaceRequest(t.workspaceId, own.id)).toMatchObject({
        kind: 'WORKSPACE_KEY_CHANGE',
        projectId: null,
        environmentId: null,
        environment: null,
      });
      expect((await repos.changeRequests.getAny(t.workspaceId, own.id))?.kind).toBe(
        'WORKSPACE_KEY_CHANGE',
      );
      expect((await repos.changeRequests.getAny(t.workspaceId, usual.id))?.kind).toBe(
        'SECRET_CHANGE',
      );
      expect(await repos.changeRequests.openWorkspaceRequest(t.workspaceId)).toEqual({
        id: own.id,
      });
      expect(
        (await repos.changeRequests.listWorkspaceRequests(t.workspaceId, { take: 10, skip: 0 }))
          .items,
      ).toHaveLength(1);
    });

    it('reports a request another transaction holds as busy, without waiting for it', async () => {
      const r = await request();
      const repos = createRepositories(db);
      await withTransaction(db, async (tx) => {
        await createRepositories(tx).changeRequests.lock(r.id);
        const started = Date.now();
        const second = await withTransaction(db, (other) =>
          createRepositories(other).changeRequests.tryLock(r.id),
        );
        expect(second).toBe(false);
        expect(Date.now() - started).toBeLessThan(2_000);
      });
      expect(
        await withTransaction(db, (tx) => createRepositories(tx).changeRequests.tryLock(r.id)),
      ).toBe(true);
      expect(await repos.changeRequests.tryLock('00000000-0000-7000-8000-000000000000')).toBe(
        false,
      );
    });
  });

  describe('decisions', () => {
    it('binds a decision to the current revision and digest', async () => {
      const r = await request();
      await expectTriggerRejection(
        approval(r.id, { proposalDigest: OTHER_DIGEST }),
        /current revision and digest/,
      );
      await expectTriggerRejection(approval(r.id, { revision: 2 }), /current revision and digest/);
      await expect(approval(r.id)).resolves.toBeDefined();
    });

    it('counts one decision per reviewer and revision', async () => {
      const r = await request();
      await approval(r.id);
      await expectViolation(approval(r.id, { decision: 'REJECTED' }), 'unique');
      await db.changeRequest.update({
        where: { id: r.id },
        data: { revision: 2, proposalDigest: OTHER_DIGEST },
      });
      await expect(
        approval(r.id, { revision: 2, proposalDigest: OTHER_DIGEST }),
      ).resolves.toBeDefined();
    });

    it('refuses decisions outside review and never rewrites one', async () => {
      const draft = await request({ status: 'DRAFT' });
      await expectTriggerRejection(approval(draft.id), /in state DRAFT cannot be reviewed/);
      const r = await request();
      const decision = await approval(r.id);
      await expectTriggerRejection(
        db.changeApproval.update({ where: { id: decision.id }, data: { decision: 'REJECTED' } }),
        /decision is immutable/,
      );
      await move(r.id, 'APPROVED');
      const late = (await db.user.create({ data: userData('late@example.test') })).id;
      await expectTriggerRejection(
        approval(r.id, { reviewerId: late }),
        /in state APPROVED cannot be reviewed/,
      );
    });

    it('does not let requesters be named as their own reviewer', async () => {
      const r = await request();
      const reviewer = (userId: string) =>
        db.changeRequestReviewer.create({
          data: { workspaceId: t.workspaceId, changeRequestId: r.id, reviewerId: userId },
        });
      await expectTriggerRejection(reviewer(t.userId), /cannot be reviewed by its requester/);
      await reviewer(reviewerId);
      await expectViolation(reviewer(reviewerId), 'unique');
    });
  });

  describe('comments', () => {
    it('allows one level of replies and keeps a deleted comment empty', async () => {
      const r = await request();
      const comment = (data: object = {}) =>
        db.changeRequestComment.create({
          data: {
            workspaceId: t.workspaceId,
            changeRequestId: r.id,
            authorId: t.userId,
            body: 'Why this key?',
            ...data,
          },
        });
      const top = await comment();
      const reply = await comment({ parentId: top.id });
      await expectTriggerRejection(comment({ parentId: reply.id }), /cannot have replies/);
      await expectViolation(
        db.changeRequestComment.update({ where: { id: top.id }, data: { deletedAt: new Date() } }),
        'check',
        'change_request_comments_body_chk',
      );
      await expectViolation(comment({ body: '' }), 'check', 'change_request_comments_body_chk');
      await expectViolation(
        comment({ mentions: Array.from({ length: 11 }, () => reviewerId) }),
        'check',
        'change_request_comments_mentions_chk',
      );
      const other = await request();
      await expectViolation(
        db.changeRequestComment.create({
          data: {
            workspaceId: t.workspaceId,
            changeRequestId: other.id,
            parentId: top.id,
            body: 'Wrong thread',
          },
        }),
        'foreign_key',
      );
    });
  });

  describe('temporary access', () => {
    const policy = (expiresAt: Date | null) =>
      db.accessPolicy.create({
        data: {
          workspaceId: t.workspaceId,
          projectId: t.projectId,
          environmentId: t.developmentId,
          workspaceMembershipId: memberId,
          roleId: role(t, 'environment-reader'),
          expiresAt,
        },
      });

    const grant = (accessPolicyId: string | null, data: object = {}) =>
      db.temporaryAccessGrant.create({
        data: {
          workspaceId: t.workspaceId,
          projectId: t.projectId,
          environmentId: t.developmentId,
          userId: reviewerId,
          workspaceMembershipId: memberId,
          roleKey: 'environment-reader',
          roleName: 'Reader',
          permissions: ['secret:read'],
          reason: 'Incident 42',
          accessPolicyId,
          expiresAt: new Date(Date.now() + HOUR),
          ...data,
        },
      });

    it('must rest on an expiring grant that ends no later than it says', async () => {
      const permanent = await policy(null);
      await expectTriggerRejection(grant(permanent.id), /expiring ALLOW grant/);
      await db.accessPolicy.update({
        where: { id: permanent.id },
        data: { expiresAt: new Date(Date.now() + 2 * HOUR) },
      });
      await expectTriggerRejection(grant(permanent.id), /expiring ALLOW grant/);
      await db.accessPolicy.update({
        where: { id: permanent.id },
        data: { expiresAt: new Date(Date.now() + HOUR / 2) },
      });
      await expect(grant(permanent.id)).resolves.toBeDefined();
    });

    it('keeps what was granted and records a revocation completely', async () => {
      const live = await policy(new Date(Date.now() + HOUR / 2));
      const row = await grant(live.id);
      const update = (data: object) =>
        db.temporaryAccessGrant.update({ where: { id: row.id }, data });
      await expectTriggerRejection(
        update({ permissions: ['secret:read', 'secret:write'] }),
        /permissions is immutable/,
      );
      await expectTriggerRejection(
        update({ expiresAt: new Date(Date.now() + 24 * HOUR) }),
        /expires_at is immutable/,
      );
      await expectViolation(
        update({ status: 'REVOKED', accessPolicyId: null }),
        'check',
        'temporary_access_grants_revoked_chk',
      );
      await expectViolation(
        update({ status: 'EXPIRED' }),
        'check',
        'temporary_access_grants_live_policy_chk',
      );
      await expectViolation(
        grant(null, { permissions: [], status: 'EXPIRED' }),
        'check',
        'temporary_access_grants_permissions_chk',
      );
    });
  });

  describe('secret shares', () => {
    async function version() {
      const secret = await createSecret(db, t);
      const created = await db.secretVersion.create({
        data: {
          workspaceId: t.workspaceId,
          secretId: secret.id,
          versionNumber: 1,
          encryptionKeyId: t.encryptionKeyId,
          createdByUserId: t.userId,
          ...fakeEnvelope(),
        },
      });
      return { secretId: secret.id, secretVersionId: created.id };
    }

    const digest = () => new Uint8Array(createHash('sha256').update(randomBytes(32)).digest());

    it('holds each mode to its shape and never stores more than a digest', async () => {
      const target = await version();
      const share = (data: object) =>
        db.secretShare.create({
          data: {
            workspaceId: t.workspaceId,
            projectId: t.projectId,
            environmentId: t.developmentId,
            ...target,
            createdById: t.userId,
            expiresAt: new Date(Date.now() + HOUR),
            ...data,
          },
        });
      const recipient = { mode: 'RECIPIENT', recipientUserId: reviewerId };
      await expectViolation(share({ mode: 'RECIPIENT' }), 'check', 'secret_shares_mode_chk');
      await expectViolation(
        share({ ...recipient, tokenDigest: digest() }),
        'check',
        'secret_shares_mode_chk',
      );
      await expectViolation(
        share({ ...recipient, requireAuthentication: false }),
        'check',
        'secret_shares_mode_chk',
      );
      await expectViolation(share({ mode: 'LINK' }), 'check', 'secret_shares_mode_chk');
      await expectViolation(
        share({ mode: 'LINK', tokenDigest: new Uint8Array(16) }),
        'check',
        'secret_shares_mode_chk',
      );
      await expectViolation(
        share({ ...recipient, maxRetrievals: 11 }),
        'check',
        'secret_shares_retrievals_chk',
      );
      await expectViolation(
        share({ ...recipient, expiresAt: new Date(Date.now() - HOUR) }),
        'check',
        'secret_shares_expiry_chk',
      );
      const token = digest();
      await share({ mode: 'LINK', tokenDigest: token });
      await expectViolation(share({ mode: 'LINK', tokenDigest: token }), 'unique');
      const columns = await db.$queryRawUnsafe<{ column_name: string }[]>(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'secret_shares'`,
      );
      const names = columns.map((c) => c.column_name);
      expect(names).toContain('token_digest');
      expect(names.filter((n) => /^(token|value|ciphertext|plaintext)$/.test(n))).toEqual([]);
    });

    it('cannot be retrieved past its limit or widened after creation', async () => {
      const target = await version();
      const share = await db.secretShare.create({
        data: {
          workspaceId: t.workspaceId,
          projectId: t.projectId,
          environmentId: t.developmentId,
          ...target,
          recipientUserId: reviewerId,
          expiresAt: new Date(Date.now() + HOUR),
        },
      });
      const update = (data: object) => db.secretShare.update({ where: { id: share.id }, data });
      await update({ retrievalCount: { increment: 1 } });
      await expectViolation(
        update({ retrievalCount: { increment: 1 } }),
        'check',
        'secret_shares_retrievals_chk',
      );
      await expectTriggerRejection(update({ maxRetrievals: 5 }), /max_retrievals is immutable/);
      await expectTriggerRejection(
        update({ expiresAt: new Date(Date.now() + 48 * HOUR) }),
        /expires_at is immutable/,
      );
      await expectTriggerRejection(
        update({ recipientUserId: t.userId }),
        /recipient_user_id is immutable/,
      );

      const access = (data: { outcome: string; reason?: string; userId?: string }) =>
        db.secretShareAccess.create({
          data: { workspaceId: t.workspaceId, shareId: share.id, ...data },
        });
      await expectViolation(
        access({ outcome: 'REFUSED' }),
        'check',
        'secret_share_accesses_outcome_chk',
      );
      await expectViolation(
        access({ outcome: 'RETRIEVED', reason: 'EXPIRED' }),
        'check',
        'secret_share_accesses_outcome_chk',
      );
      const record = await access({ outcome: 'RETRIEVED', userId: reviewerId });
      await expectTriggerRejection(
        db.secretShareAccess.update({ where: { id: record.id }, data: { outcome: 'REFUSED' } }),
        /outcome is immutable/,
      );
    });

    it('refuses a share of a version that belongs to another secret', async () => {
      const first = await version();
      const other = await createSecret(db, t, 'OTHER_KEY');
      await expectViolation(
        db.secretShare.create({
          data: {
            workspaceId: t.workspaceId,
            projectId: t.projectId,
            environmentId: t.developmentId,
            secretId: other.id,
            secretVersionId: first.secretVersionId,
            recipientUserId: reviewerId,
            expiresAt: new Date(Date.now() + HOUR),
          },
        }),
        'foreign_key',
      );
    });
  });
});
