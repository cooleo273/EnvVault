import { createHash } from 'node:crypto';
import { generateKeyring, LocalKeyProvider } from '@envvault/crypto';
import { truncateAllTables } from '@envvault/database/testing';
import {
  approvalInboxSchema,
  changeRequestActivitySchema,
  changeRequestCommentListSchema,
  changeRequestCommentSchema,
  changeRequestListSchema,
  changeRequestSchema,
  createdSecretShareSchema,
  notificationListSchema,
  receivedShareListSchema,
  requestedTemporaryAccessSchema,
  retrievedShareSchema,
  reviewerOptionsSchema,
  secretShareDetailSchema,
  secretShareListSchema,
  shareLinkStatusSchema,
  snapshotSummarySchema,
  temporaryAccessGrantSchema,
  temporaryAccessListSchema,
  temporaryAccessOptionsSchema,
  type ChangeRequest,
} from '@envvault/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CollaborationWorkerService } from '../src/collaboration/collaboration-worker.service.js';
import { Harness, type TestUser } from './support/harness.js';
import { client } from './support/secrets-world.js';

// Synthetic values only.
const VALUE = 'synthetic-collab-value-91c7e2';
const NEXT = 'synthetic-collab-next-44ab0d';

let h: Harness;
let api: ReturnType<typeof client>;
let worker: CollaborationWorkerService;

beforeAll(async () => {
  h = await Harness.start(
    { STEP_UP_RATE_LIMIT: '100', SECRET_SHARE_RATE_LIMIT: '1000' },
    {
      encryption: {
        status: 'ready',
        provider: new LocalKeyProvider(generateKeyring(), { nodeEnv: 'test' }),
      },
    },
  );
  api = client(h);
  worker = h.app.get(CollaborationWorkerService);
});
afterAll(async () => {
  await h.stop();
});
beforeEach(async () => {
  await truncateAllTables(h.db);
});

/**
 * A project whose protected Production asks for two reviewers. The author
 * can propose and (outside review) write, two people can review, one can
 * apply, and nobody holds two of those on Production.
 */
async function world(label = 'collab') {
  const w = await api.world(label);
  const author = h.newUser(`${label}-author`);
  const authorMembership = await api.addToProject(w, author, 'project-developer');
  await api.grant(w, w.prod, authorMembership, 'environment-writer');
  const first = h.newUser(`${label}-first`);
  const firstMembership = await api.addToProject(w, first, 'project-viewer');
  await api.grant(w, w.prod, firstMembership, 'environment-approver');
  const second = h.newUser(`${label}-second`);
  const secondMembership = await api.addToProject(w, second, 'project-viewer');
  await api.grant(w, w.prod, secondMembership, 'environment-approver');
  const applier = h.newUser(`${label}-applier`);
  const applierMembership = await api.addToProject(w, applier, 'project-viewer');
  await api.grant(w, w.prod, applierMembership, 'environment-releaser');
  const outsider = h.newUser(`${label}-outsider`);
  const outsiderMembership = await api.join(w.owner, w.ws, outsider);
  const project = `/workspaces/${w.ws}/projects/${w.project}`;
  return {
    ...w,
    author,
    authorMembership,
    first,
    firstMembership,
    second,
    secondMembership,
    applier,
    applierMembership,
    outsider,
    outsiderMembership,
    base: project,
    env: (id: string) => `${project}/environments/${id}`,
    requests: `${project}/change-requests`,
  };
}
type World = Awaited<ReturnType<typeof world>>;

const reviewed = (w: World, requiredApprovals = 2) =>
  h.db.environment.update({ where: { id: w.prod }, data: { requiredApprovals } });

const seed = (w: World, key: string, value = VALUE) =>
  api.createSecret(w.author, w.secrets(w.prod), { key, value, type: 'SECRET' });

function propose(w: World, items: object[], extra: object = {}, user: TestUser = w.author) {
  return api.ok(
    api.call(user, 'post', `${w.env(w.prod)}/change-requests`, {
      kind: 'SECRET_CHANGE',
      title: 'Rotate the payment key',
      items,
      ...extra,
    }),
    201,
    changeRequestSchema,
  );
}

const stamp = (r: ChangeRequest) => ({ revision: r.revision, proposalDigest: r.proposalDigest });

const act = (w: World, user: TestUser, r: ChangeRequest, action: string, body: object = stamp(r)) =>
  api.call(user, 'post', `${w.requests}/${r.id}/${action}`, body);

const read = (w: World, user: TestUser, id: string) =>
  api.ok(api.call(user, 'get', `${w.requests}/${id}`), 200, changeRequestSchema);

async function approved(w: World, items: object[]) {
  const request = await propose(w, items);
  await api.ok(act(w, w.first, request, 'approve'), 200);
  return api.ok(act(w, w.second, request, 'approve'), 200, changeRequestSchema);
}

const notices = async (user: TestUser) =>
  (await api.ok(api.call(user, 'get', '/notifications'), 200, notificationListSchema)).items;

async function everythingStored(): Promise<string> {
  const [requests, items, audit, notifications, shares, accesses, comments] = await Promise.all([
    h.db.changeRequest.findMany(),
    h.db.changeRequestItem.findMany(),
    h.db.auditEvent.findMany(),
    h.db.notification.findMany(),
    h.db.secretShare.findMany(),
    h.db.secretShareAccess.findMany(),
    h.db.changeRequestComment.findMany(),
  ]);
  const text = (v: unknown) =>
    JSON.stringify(v, (_k, x: unknown) =>
      x instanceof Uint8Array ? Buffer.from(x).toString('latin1') : x,
    );
  return text({ requests, items, audit, notifications, shares, accesses, comments });
}

describe('change requests', () => {
  it('refuses direct writes where the environment asks for reviewers', async () => {
    const w = await world();
    const existing = await seed(w, 'EXISTING');
    await reviewed(w);
    const path = w.secrets(w.prod);
    expect(
      await api.fails(
        api.call(w.author, 'post', path, { key: 'DIRECT', value: VALUE, type: 'SECRET' }),
        409,
      ),
    ).toBe('CHANGE_REQUEST_REQUIRED');
    expect(
      await api.fails(
        api.call(w.author, 'patch', `${path}/${existing.id}`, { expectedRevision: 1, value: NEXT }),
        409,
      ),
    ).toBe('CHANGE_REQUEST_REQUIRED');
    expect(await api.fails(api.call(w.author, 'delete', `${path}/${existing.id}`), 409)).toBe(
      'CHANGE_REQUEST_REQUIRED',
    );
    expect(await h.db.secretVersion.count()).toBe(1);
    const denied = await h.db.auditEvent.findMany({ where: { action: 'secret.access_denied' } });
    expect(denied.length).toBe(3);
  });

  it('takes two independent approvals, applies once and keeps history immutable', async () => {
    const w = await world();
    const existing = await seed(w, 'PAYMENT_KEY');
    await reviewed(w);
    const request = await propose(w, [
      { operation: 'CREATE', key: 'NEW_KEY', value: NEXT, type: 'SECRET' },
      { operation: 'UPDATE', secretId: existing.id, expectedRevision: 1, value: NEXT },
    ]);
    expect(request.status).toBe('PENDING_REVIEW');
    expect(request.requiredApprovals).toBe(2);
    expect(request.approvals).toBe(0);
    expect(request.items.map((i) => [i.operation, i.key, i.changesValue])).toEqual([
      ['CREATE', 'NEW_KEY', true],
      ['UPDATE', 'PAYMENT_KEY', true],
    ]);
    expect(JSON.stringify(request)).not.toContain(NEXT);

    expect(await api.fails(act(w, w.author, request, 'approve'), 403)).toBe(
      'CHANGE_REQUEST_SELF_REVIEW',
    );
    expect(await api.fails(act(w, w.applier, request, 'approve'), 403)).toBe('FORBIDDEN');
    expect(await api.fails(act(w, w.outsider, request, 'approve'), 404)).toBe('NOT_FOUND');
    expect(
      await api.fails(act(w, w.first, request, 'approve', { ...stamp(request), revision: 2 }), 409),
    ).toBe('CHANGE_REQUEST_STALE');
    expect(
      await api.fails(
        act(w, w.first, request, 'approve', {
          revision: 1,
          proposalDigest: 'a'.repeat(64),
        }),
        409,
      ),
    ).toBe('CHANGE_REQUEST_STALE');

    const once = await api.ok(act(w, w.first, request, 'approve'), 200, changeRequestSchema);
    expect([once.status, once.approvals]).toEqual(['PENDING_REVIEW', 1]);
    expect(await api.fails(act(w, w.first, request, 'approve'), 409)).toBe(
      'CHANGE_REQUEST_ALREADY_REVIEWED',
    );
    expect(await api.fails(act(w, w.applier, request, 'apply'), 409)).toBe(
      'CHANGE_REQUEST_NOT_APPROVED',
    );
    expect(await h.db.secretVersion.count()).toBe(1);

    const twice = await api.ok(act(w, w.second, request, 'approve'), 200, changeRequestSchema);
    expect([twice.status, twice.approvals]).toEqual(['APPROVED', 2]);

    // The author and a reviewer hold no right to apply here; neither does the owner by role.
    for (const user of [w.author, w.first, w.owner]) {
      expect(await api.fails(act(w, user, request, 'apply'), 403)).toBe('FORBIDDEN');
    }
    const applied = await api.ok(act(w, w.applier, request, 'apply'), 200, changeRequestSchema);
    expect(applied.status).toBe('APPLIED');
    expect(applied.outcome?.applied).toBe(2);
    expect(applied.appliedBy?.email).toBe(w.applier.email);

    const versions = await h.db.secretVersion.findMany({
      where: { secretId: existing.id },
      orderBy: { versionNumber: 'asc' },
    });
    expect(versions.map((v) => [v.versionNumber, v.origin])).toEqual([
      [1, 'CREATE'],
      [2, 'UPDATE'],
    ]);
    expect(await h.db.secret.count({ where: { key: 'NEW_KEY', deletedAt: null } })).toBe(1);

    expect(await api.fails(act(w, w.applier, request, 'apply'), 409)).toBe(
      'CHANGE_REQUEST_INVALID_STATE',
    );
    expect(await api.fails(act(w, w.first, request, 'approve'), 409)).toBe(
      'CHANGE_REQUEST_INVALID_STATE',
    );
    expect(await h.db.secretVersion.count()).toBe(3);

    const activity = await api.ok(
      api.call(w.first, 'get', `${w.requests}/${request.id}/activity`),
      200,
      changeRequestActivitySchema,
    );
    expect(activity.items.map((i) => i.action)).toEqual(
      expect.arrayContaining([
        'change_request.created',
        'change_request.review_denied',
        'change_request.approved',
        'change_request.execution_started',
        'change_request.applied',
      ]),
    );
    const written = await h.db.auditEvent.findMany({
      where: { action: { in: ['secret.created', 'secret.value_changed'] }, environmentId: w.prod },
    });
    expect(
      written.filter((e) => (e.metadata as { changeRequestId?: string }).changeRequestId).length,
    ).toBe(2);
    expect((await notices(w.author)).map((n) => n.type)).toEqual(
      expect.arrayContaining(['change_request.approved', 'change_request.applied']),
    );
    expect(await everythingStored()).not.toContain(NEXT);
  });

  it('discards approvals when the proposal changes', async () => {
    const w = await world();
    const existing = await seed(w, 'API_TOKEN');
    await reviewed(w);
    const request = await propose(w, [
      { operation: 'UPDATE', secretId: existing.id, expectedRevision: 1, value: NEXT },
    ]);
    await api.ok(act(w, w.first, request, 'approve'), 200);
    expect(
      await api.fails(
        api.call(w.first, 'patch', `${w.requests}/${request.id}`, { title: 'Mine now' }),
        403,
      ),
    ).toBe('FORBIDDEN');
    const revised = await api.ok(
      api.call(w.author, 'patch', `${w.requests}/${request.id}`, {
        items: [{ operation: 'DELETE', secretId: existing.id, expectedRevision: 1 }],
      }),
      200,
      changeRequestSchema,
    );
    expect([revised.revision, revised.approvals, revised.status]).toEqual([2, 0, 'PENDING_REVIEW']);
    expect(revised.proposalDigest).not.toBe(request.proposalDigest);
    expect(revised.decisions.map((d) => d.current)).toEqual([false]);
    // The superseded proposal, encrypted value included, is gone.
    expect(await h.db.changeRequestItem.count({ where: { ciphertext: { not: null } } })).toBe(0);
    expect(await api.fails(act(w, w.second, request, 'approve'), 409)).toBe('CHANGE_REQUEST_STALE');
    await api.ok(act(w, w.first, revised, 'approve'), 200);
    const again = await api.ok(act(w, w.second, revised, 'approve'), 200, changeRequestSchema);
    expect(again.status).toBe('APPROVED');
    const edited = await api.ok(
      api.call(w.author, 'patch', `${w.requests}/${request.id}`, {
        items: [{ operation: 'UPDATE', secretId: existing.id, expectedRevision: 1, value: NEXT }],
      }),
      200,
      changeRequestSchema,
    );
    expect([edited.revision, edited.approvals, edited.status]).toEqual([3, 0, 'PENDING_REVIEW']);
    expect(await api.fails(act(w, w.applier, again, 'apply'), 409)).toBe(
      'CHANGE_REQUEST_NOT_APPROVED',
    );
  });

  it('checks reviewers again when the request is applied', async () => {
    const w = await world();
    const existing = await seed(w, 'DB_URL');
    await reviewed(w);
    const request = await approved(w, [
      { operation: 'UPDATE', secretId: existing.id, expectedRevision: 1, value: NEXT },
    ]);
    await h.db.accessPolicy.deleteMany({
      where: { environmentId: w.prod, workspaceMembershipId: w.secondMembership },
    });
    expect(await api.fails(act(w, w.applier, request, 'apply'), 409)).toBe(
      'CHANGE_REQUEST_NOT_APPROVED',
    );
    const back = await read(w, w.first, request.id);
    expect([back.status, back.approvals]).toEqual(['PENDING_REVIEW', 1]);
    expect(await h.db.secretVersion.count()).toBe(1);
  });

  it('does not apply over a variable that changed since the proposal', async () => {
    const w = await world();
    const existing = await seed(w, 'CACHE_URL');
    await reviewed(w);
    const request = await approved(w, [
      { operation: 'UPDATE', secretId: existing.id, expectedRevision: 1, value: NEXT },
    ]);
    await reviewed(w, 0);
    await api.ok(
      api.call(w.author, 'patch', `${w.secrets(w.prod)}/${existing.id}`, {
        expectedRevision: 1,
        description: 'changed elsewhere',
      }),
      200,
    );
    await reviewed(w);
    const outcome = await api.ok(act(w, w.applier, request, 'apply'), 200, changeRequestSchema);
    expect(outcome.status).toBe('CONFLICTED');
    expect(outcome.outcome?.conflicts).toEqual(['CACHE_URL']);
    expect(await h.db.secretVersion.count()).toBe(1);
    const revised = await api.ok(
      api.call(w.author, 'patch', `${w.requests}/${request.id}`, {
        items: [{ operation: 'UPDATE', secretId: existing.id, expectedRevision: 2, value: NEXT }],
      }),
      200,
      changeRequestSchema,
    );
    expect([revised.status, revised.approvals]).toEqual(['PENDING_REVIEW', 0]);
  });

  it('runs an approved request exactly once under concurrent applies', async () => {
    const w = await world();
    const existing = await seed(w, 'QUEUE_URL');
    await reviewed(w);
    const request = await approved(w, [
      { operation: 'UPDATE', secretId: existing.id, expectedRevision: 1, value: NEXT },
    ]);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => act(w, w.applier, request, 'apply')),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 200).length).toBe(1);
    expect(statuses.filter((s) => s === 409).length).toBe(3);
    expect(await h.db.secretVersion.count({ where: { secretId: existing.id } })).toBe(2);
  });

  it('counts each reviewer once under concurrent approvals', async () => {
    const w = await world();
    await reviewed(w);
    const request = await propose(w, [
      { operation: 'CREATE', key: 'RACE', value: NEXT, type: 'SECRET' },
    ]);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => act(w, w.first, request, 'approve')),
    );
    expect(results.filter((r) => r.status === 200).length).toBe(1);
    const after = await read(w, w.first, request.id);
    expect([after.status, after.approvals]).toEqual(['PENDING_REVIEW', 1]);
    expect(await h.db.changeApproval.count()).toBe(1);
  });

  it('closes on rejection, cancellation and expiry', async () => {
    const w = await world();
    await reviewed(w);
    const item = (key: string) => [{ operation: 'CREATE', key, value: NEXT, type: 'SECRET' }];
    const rejected = await propose(w, item('ONE'));
    const afterReject = await api.ok(act(w, w.first, rejected, 'reject'), 200, changeRequestSchema);
    expect(afterReject.status).toBe('REJECTED');
    expect(await api.fails(act(w, w.second, rejected, 'approve'), 409)).toBe(
      'CHANGE_REQUEST_INVALID_STATE',
    );

    const cancelled = await propose(w, item('TWO'));
    expect(await api.fails(act(w, w.first, cancelled, 'cancel', {}), 403)).toBe('FORBIDDEN');
    const afterCancel = await api.ok(
      act(w, w.author, cancelled, 'cancel', {}),
      200,
      changeRequestSchema,
    );
    expect(afterCancel.status).toBe('CANCELLED');

    const late = await propose(w, item('THREE'));
    await h.db.changeRequest.update({
      where: { id: late.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(await api.fails(act(w, w.first, late, 'approve'), 409)).toBe('CHANGE_REQUEST_EXPIRED');
    expect((await read(w, w.author, late.id)).status).toBe('EXPIRED');

    const swept = await propose(w, item('FOUR'));
    await worker.sweep(new Date(Date.now() + 40 * 86_400_000));
    expect((await read(w, w.author, swept.id)).status).toBe('EXPIRED');
    expect((await notices(w.author)).map((n) => n.type)).toContain('change_request.expired');
    expect(await h.db.secret.count()).toBe(0);
  });

  it('refuses a state the database does not allow', async () => {
    const w = await world();
    await reviewed(w);
    const request = await propose(w, [
      { operation: 'CREATE', key: 'STATE', value: NEXT, type: 'SECRET' },
    ]);
    await api.ok(act(w, w.first, request, 'reject'), 200);
    await expect(
      h.db.changeRequest.update({ where: { id: request.id }, data: { status: 'APPROVED' } }),
    ).rejects.toThrow();
    await expect(
      h.db.changeApproval.updateMany({ data: { decision: 'APPROVED' } }),
    ).rejects.toThrow();
  });

  it('keeps drafts private and hides requests across projects and tenants', async () => {
    const w = await world();
    await reviewed(w);
    const draft = await propose(
      w,
      [{ operation: 'CREATE', key: 'DRAFT_KEY', value: NEXT, type: 'SECRET' }],
      { submit: false },
    );
    expect(draft.status).toBe('DRAFT');
    expect(await api.fails(api.call(w.first, 'get', `${w.requests}/${draft.id}`), 404)).toBe(
      'NOT_FOUND',
    );
    const submitted = await api.ok(act(w, w.author, draft, 'submit', {}), 200, changeRequestSchema);
    expect(submitted.status).toBe('PENDING_REVIEW');

    const other = await world('other');
    const foreign = `/workspaces/${other.ws}/projects/${other.project}/change-requests/${draft.id}`;
    expect(await api.fails(api.call(other.owner, 'get', foreign), 404)).toBe('NOT_FOUND');
    expect(
      await api.fails(api.call(other.owner, 'post', `${foreign}/approve`, stamp(submitted)), 404),
    ).toBe('NOT_FOUND');
    expect(await api.fails(api.call(other.owner, 'get', `${w.requests}/${draft.id}`), 404)).toBe(
      'NOT_FOUND',
    );
    expect(await api.fails(api.call(w.first, 'get', `${w.requests}/not-a-uuid`), 404)).toBe(
      'NOT_FOUND',
    );
    const list = await api.ok(
      api.call(w.outsider, 'get', `/workspaces/${w.ws}/approvals?view=all`),
      200,
      approvalInboxSchema,
    );
    expect(list.items).toEqual([]);
  });

  it('validates a proposal against the environment before storing it', async () => {
    const w = await world();
    const existing = await seed(w, 'TAKEN');
    await reviewed(w);
    const post = (items: object[]) =>
      api.call(w.author, 'post', `${w.env(w.prod)}/change-requests`, {
        kind: 'SECRET_CHANGE',
        title: 'Bad proposal',
        items,
      });
    expect(await api.fails(post([{ operation: 'CREATE', key: 'TAKEN', value: NEXT }]), 409)).toBe(
      'SECRET_KEY_TAKEN',
    );
    expect(
      await api.fails(
        post([{ operation: 'UPDATE', secretId: existing.id, expectedRevision: 9, value: NEXT }]),
        409,
      ),
    ).toBe('SECRET_CONFLICT');
    expect(
      await api.fails(
        post([{ operation: 'DELETE', secretId: w.project, expectedRevision: 1 }]),
        404,
      ),
    ).toBe('NOT_FOUND');
    await api.fails(post([]), 400);
    expect(
      await api.fails(
        api.call(w.first, 'post', `${w.env(w.prod)}/change-requests`, {
          kind: 'SECRET_CHANGE',
          title: 'No right to propose',
          items: [{ operation: 'CREATE', key: 'X', value: NEXT }],
        }),
        403,
      ),
    ).toBe('FORBIDDEN');
    expect(
      await api.fails(
        api.call(w.author, 'post', `${w.env(w.prod)}/change-requests`, {
          kind: 'SECRET_CHANGE',
          title: 'Asks an ineligible reviewer',
          items: [{ operation: 'CREATE', key: 'Y', value: NEXT }],
          reviewerIds: [
            (await h.db.user.findFirstOrThrow({ where: { email: w.applier.email } })).id,
          ],
        }),
        422,
      ),
    ).toBe('REVIEWER_NOT_ELIGIBLE');
    expect(await h.db.changeRequest.count()).toBe(0);
  });

  it('applies deletes, restores, rollbacks and metadata changes', async () => {
    const w = await world();
    const rolled = await seed(w, 'ROLLED');
    const removed = await seed(w, 'REMOVED');
    const gone = await seed(w, 'GONE');
    const renamed = await api.createSecret(w.author, w.secrets(w.prod), {
      key: 'OLD_NAME',
      value: 'plain',
      type: 'STRING',
    });
    await api.ok(
      api.call(w.author, 'patch', `${w.secrets(w.prod)}/${rolled.id}`, {
        expectedRevision: 1,
        value: NEXT,
      }),
      200,
    );
    await api.ok(api.call(w.author, 'delete', `${w.secrets(w.prod)}/${gone.id}`), 204);
    const firstVersion = await h.db.secretVersion.findFirstOrThrow({
      where: { secretId: rolled.id, versionNumber: 1 },
    });
    const deleted = await h.db.secret.findUniqueOrThrow({ where: { id: gone.id } });
    await reviewed(w);
    const request = await approved(w, [
      {
        operation: 'ROLLBACK',
        secretId: rolled.id,
        expectedRevision: 2,
        versionId: firstVersion.id,
      },
      { operation: 'DELETE', secretId: removed.id, expectedRevision: 1 },
      { operation: 'RESTORE', secretId: gone.id },
      {
        operation: 'METADATA',
        secretId: renamed.id,
        expectedRevision: 1,
        patch: { key: 'NEW_NAME', description: 'Renamed in review' },
      },
    ]);
    expect(request.items.find((i) => i.operation === 'ROLLBACK')?.targetVersion).toBe(1);
    expect(request.items.find((i) => i.operation === 'METADATA')?.renamedTo).toBe('NEW_NAME');
    expect(deleted.deletedAt).not.toBeNull();
    const applied = await api.ok(act(w, w.applier, request, 'apply'), 200, changeRequestSchema);
    expect(applied.status).toBe('APPLIED');
    const state = await h.db.secret.findMany({ orderBy: { key: 'asc' } });
    expect(state.map((s) => [s.key, s.deletedAt === null])).toEqual([
      ['GONE', true],
      ['NEW_NAME', true],
      ['REMOVED', false],
      ['ROLLED', true],
    ]);
    const versions = await h.db.secretVersion.findMany({
      where: { secretId: rolled.id },
      orderBy: { versionNumber: 'asc' },
    });
    expect(versions.map((v) => v.origin)).toEqual(['CREATE', 'UPDATE', 'ROLLBACK']);
    expect(versions[2]?.restoredFromVersionId).toBe(firstVersion.id);
  });

  it('restores a snapshot only as an approved request', async () => {
    const w = await world();
    const kept = await seed(w, 'KEPT');
    const snapshot = await api.ok(
      api.call(w.author, 'post', `${w.env(w.prod)}/snapshots`, { description: 'Before release' }),
      201,
      snapshotSummarySchema,
    );
    await api.ok(
      api.call(w.author, 'patch', `${w.secrets(w.prod)}/${kept.id}`, {
        expectedRevision: 1,
        value: NEXT,
      }),
      200,
    );
    await seed(w, 'ADDED_LATER');
    await reviewed(w);
    await api.stepUp(w.author);
    expect(
      await api.fails(
        api.call(w.author, 'post', `${w.env(w.prod)}/snapshots/${snapshot.id}/restore`, {
          expectedState: [],
          removeAdded: true,
        }),
        409,
      ),
    ).toBe('CHANGE_REQUEST_REQUIRED');
    const request = await api.ok(
      api.call(w.author, 'post', `${w.env(w.prod)}/change-requests`, {
        kind: 'SNAPSHOT_RESTORE',
        title: 'Roll back the release',
        snapshot: { snapshotId: snapshot.id },
      }),
      201,
      changeRequestSchema,
    );
    expect(request.snapshot).toEqual({
      snapshotId: snapshot.id,
      name: 'Before release',
      removeAdded: true,
    });
    expect(request.summary.keys).toEqual(['ADDED_LATER', 'KEPT']);
    await api.ok(act(w, w.first, request, 'approve'), 200);
    await api.ok(act(w, w.second, request, 'approve'), 200);
    expect(await api.fails(act(w, w.applier, request, 'apply'), 403)).toBe('STEP_UP_REQUIRED');
    await api.stepUp(w.applier);
    const applied = await api.ok(act(w, w.applier, request, 'apply'), 200, changeRequestSchema);
    expect(applied.status).toBe('APPLIED');
    expect(applied.outcome?.applied).toBe(2);
    expect(await h.db.secret.count({ where: { deletedAt: null } })).toBe(1);
    expect(await h.db.secretVersion.count({ where: { secretId: kept.id } })).toBe(3);
  });

  it('asks for one reviewer even where the environment asks for none', async () => {
    const w = await world();
    await api.grant(w, w.dev, w.firstMembership, 'environment-approver');
    await api.grant(w, w.dev, w.applierMembership, 'environment-releaser');
    const request = await api.ok(
      api.call(w.author, 'post', `${w.env(w.dev)}/change-requests`, {
        kind: 'SECRET_CHANGE',
        title: 'Optional review',
        items: [{ operation: 'CREATE', key: 'REVIEWED_ANYWAY', value: NEXT }],
      }),
      201,
      changeRequestSchema,
    );
    expect(request.requiredApprovals).toBe(1);
    expect(await api.fails(act(w, w.applier, request, 'apply'), 409)).toBe(
      'CHANGE_REQUEST_NOT_APPROVED',
    );
    const one = await api.ok(act(w, w.first, request, 'approve'), 200, changeRequestSchema);
    expect(one.status).toBe('APPROVED');
    const applied = await api.ok(act(w, w.applier, request, 'apply'), 200, changeRequestSchema);
    expect(applied.status).toBe('APPLIED');
    // Direct writes stay open here.
    await api.createSecret(w.author, w.secrets(w.dev), { key: 'DIRECT', value: VALUE });
  });

  it('lists what waits on each person in the inbox and notifies them', async () => {
    const w = await world();
    await reviewed(w);
    const options = await api.ok(
      api.call(w.author, 'get', `${w.env(w.prod)}/change-requests/reviewers`),
      200,
      reviewerOptionsSchema,
    );
    expect(options.items.map((u) => u.email).sort()).toEqual(
      [w.first.email, w.second.email, w.owner.email].sort(),
    );
    const firstId = options.items.find((u) => u.email === w.first.email)?.id ?? '';
    const request = await propose(w, [{ operation: 'CREATE', key: 'INBOX', value: NEXT }], {
      reviewerIds: [firstId],
    });
    const inbox = (user: TestUser, view: string) =>
      api.ok(
        api.call(user, 'get', `/workspaces/${w.ws}/approvals?view=${view}`),
        200,
        approvalInboxSchema,
      );
    const waiting = await inbox(w.first, 'pending_review');
    expect(waiting.pendingReview).toBe(1);
    expect(waiting.items.map((i) => [i.id, i.source, i.viewer.canReview])).toEqual([
      [request.id, 'change_request', true],
    ]);
    expect(waiting.items[0]?.link).toBe(
      `/workspaces/${w.ws}/projects/${w.project}/change-requests/${request.id}`,
    );
    expect((await inbox(w.author, 'pending_review')).items).toEqual([]);
    expect((await inbox(w.author, 'requested')).items.map((i) => i.id)).toEqual([request.id]);
    expect((await notices(w.first)).map((n) => n.type)).toEqual(['change_request.review_assigned']);
    expect(await notices(w.second)).toEqual([]);

    await api.ok(act(w, w.first, request, 'approve'), 200);
    expect((await inbox(w.first, 'pending_review')).items).toEqual([]);
    expect((await inbox(w.second, 'pending_review')).items.map((i) => i.id)).toEqual([request.id]);
    const listed = await api.ok(
      api.call(w.second, 'get', `${w.requests}?view=pending_review&q=payment`),
      200,
      changeRequestListSchema,
    );
    expect(listed.items.map((i) => i.id)).toEqual([request.id]);
    expect(JSON.stringify(waiting)).not.toContain(NEXT);
  });
});

describe('comments', () => {
  async function discussed() {
    const w = await world();
    await reviewed(w);
    const request = await propose(w, [{ operation: 'CREATE', key: 'TALK', value: NEXT }]);
    const path = `${w.requests}/${request.id}/comments`;
    const ids = Object.fromEntries(
      (await h.db.user.findMany()).map((u) => [u.email, u.id]),
    ) as Record<string, string>;
    return { w, request, path, id: (user: TestUser) => ids[user.email] ?? '' };
  }

  it('threads, mentions, resolves and audits without leaking beyond access', async () => {
    const { w, request, path, id } = await discussed();
    const markup = '<script>alert(1)</script> <img src=x onerror=alert(2)> **not markdown**';
    const top = await api.ok(
      api.call(w.first, 'post', path, { body: markup, mentions: [id(w.second)] }),
      201,
      changeRequestCommentSchema,
    );
    expect(top.body).toBe(markup);
    expect(top.mentions.map((m) => m.email)).toEqual([w.second.email]);
    const reply = await api.ok(
      api.call(w.author, 'post', path, { body: 'Agreed.', parentId: top.id }),
      201,
      changeRequestCommentSchema,
    );
    expect(
      await api.fails(api.call(w.first, 'post', path, { body: 'Nested', parentId: reply.id }), 422),
    ).toBe('VALIDATION_FAILED');
    expect(
      await api.fails(
        api.call(w.first, 'post', path, { body: 'Hello', mentions: [id(w.outsider)] }),
        422,
      ),
    ).toBe('MENTION_NOT_ALLOWED');
    await api.fails(api.call(w.first, 'post', path, { body: 'x'.repeat(4001) }), 400);
    await api.fails(api.call(w.first, 'post', path, { body: 'bell\u0007' }), 400);
    await api.fails(api.call(w.first, 'post', path, { body: '   ' }), 400);
    expect(await api.fails(api.call(w.outsider, 'get', path), 404)).toBe('NOT_FOUND');
    expect(await api.fails(api.call(w.outsider, 'post', path, { body: 'Let me in' }), 404)).toBe(
      'NOT_FOUND',
    );

    expect((await notices(w.second)).map((n) => n.type)).toContain('change_request.mentioned');
    expect((await notices(w.author)).map((n) => n.type)).toContain('change_request.commented');
    expect(await notices(w.outsider)).toEqual([]);

    expect(
      await api.fails(api.call(w.second, 'patch', `${path}/${top.id}`, { body: 'Mine' }), 403),
    ).toBe('FORBIDDEN');
    const edited = await api.ok(
      api.call(w.first, 'patch', `${path}/${top.id}`, { body: 'Edited text' }),
      200,
      changeRequestCommentSchema,
    );
    expect(edited.editedAt).not.toBeNull();
    const resolved = await api.ok(
      api.call(w.author, 'post', `${path}/${top.id}/resolve`),
      200,
      changeRequestCommentSchema,
    );
    expect(resolved.resolvedBy?.email).toBe(w.author.email);
    await api.ok(api.call(w.first, 'post', `${path}/${top.id}/reopen`), 200);
    expect(await api.fails(api.call(w.applier, 'delete', `${path}/${reply.id}`), 403)).toBe(
      'FORBIDDEN',
    );
    await api.ok(api.call(w.author, 'delete', `${path}/${reply.id}`), 204);
    expect(
      await api.fails(api.call(w.author, 'patch', `${path}/${reply.id}`, { body: 'Back' }), 409),
    ).toBe('COMMENT_NOT_EDITABLE');

    const list = await api.ok(api.call(w.second, 'get', path), 200, changeRequestCommentListSchema);
    expect(list.items.map((c) => [c.body, c.deletedAt === null])).toEqual([
      ['Edited text', true],
      [null, false],
    ]);
    expect(list.mentionable.map((u) => u.email)).not.toContain(w.outsider.email);
    const actions = (await h.db.auditEvent.findMany({ where: { resourceId: request.id } })).map(
      (e) => e.action,
    );
    expect(actions).toEqual(
      expect.arrayContaining([
        'change_request.commented',
        'change_request.comment_edited',
        'change_request.comment_deleted',
        'change_request.comment_resolved',
        'change_request.comment_reopened',
      ]),
    );
    const audited = JSON.stringify(await h.db.auditEvent.findMany());
    expect(audited).not.toContain('Edited text');
    expect(audited).not.toContain('alert(1)');
  });
});

describe('temporary access', () => {
  const HOUR = 60;

  async function setup() {
    const w = await world('temp');
    const guest = h.newUser('temp-guest');
    const guestMembership = await api.addToProject(w, guest, 'project-viewer');
    const path = `${w.env(w.prod)}/temporary-access`;
    const list = (user: TestUser, query = '') =>
      api.ok(
        api.call(user, 'get', `/workspaces/${w.ws}/temporary-access${query}`),
        200,
        temporaryAccessListSchema,
      );
    const probe = await seed(w, 'PROBE');
    // Reading a value is what a protected environment never hands out by role.
    const canList = async (user: TestUser) => {
      await api.stepUp(user);
      return (await api.call(user, 'post', `${w.secrets(w.prod)}/${probe.id}/reveal`)).status;
    };
    const grant = (body: object, user: TestUser = w.owner) => api.call(user, 'post', path, body);
    return { w, guest, guestMembership, path, list, canList, grant };
  }

  it('grants the exact role until it expires and enforces the expiry on the server', async () => {
    const { w, guest, guestMembership, path, list, canList, grant } = await setup();
    const options = await api.ok(
      api.call(w.owner, 'get', `${path}/options`),
      200,
      temporaryAccessOptionsSchema,
    );
    expect(options.canGrant).toBe(true);
    expect(options.maxDurationMinutes).toBe(72 * HOUR);
    expect(options.members.map((m) => m.user.email)).toContain(guest.email);
    expect(await canList(guest)).toBe(403);

    const body = {
      workspaceMembershipId: guestMembership,
      roleKey: 'environment-reader',
      durationMinutes: 2 * HOUR,
      reason: 'On call this evening',
    };
    expect(await api.fails(grant({ ...body, durationMinutes: 73 * HOUR }), 422)).toBe(
      'TEMPORARY_ACCESS_TOO_LONG',
    );
    await api.fails(grant({ ...body, durationMinutes: 5 }), 400);
    await api.fails(grant({ ...body, reason: '' }), 400);
    expect(await api.fails(grant(body, w.author), 403)).toBe('FORBIDDEN');
    expect(await api.fails(grant(body, guest), 403)).toBe('FORBIDDEN');
    const ownerMembership = await h.db.workspaceMembership.findFirstOrThrow({
      where: { workspaceId: w.ws, user: { email: w.owner.email } },
    });
    expect(
      await api.fails(grant({ ...body, workspaceMembershipId: ownerMembership.id }), 409),
    ).toBe('CANNOT_CHANGE_OWN_ACCESS');
    expect(
      await api.fails(grant({ ...body, workspaceMembershipId: w.outsiderMembership }), 422),
    ).toBe('NOT_PROJECT_MEMBER');

    const created = await api.ok(grant(body), 201, temporaryAccessGrantSchema);
    expect(created.status).toBe('ACTIVE');
    expect(created.role.permissions).toEqual([
      'environment:read',
      'secret:list',
      'secret:read',
      'secret:runtime',
    ]);
    expect(created.remainingSeconds).toBeGreaterThan(7000);
    expect(await api.fails(grant(body), 409)).toBe('TEMPORARY_ACCESS_EXISTS');
    expect(await canList(guest)).toBe(200);
    // The role reads; nothing more came with it.
    expect(
      await api.fails(
        api.call(guest, 'post', w.secrets(w.prod), { key: 'NOPE', value: VALUE }),
        403,
      ),
    ).toBe('FORBIDDEN');
    expect((await notices(guest)).map((n) => n.type)).toEqual(['temporary_access.granted']);
    expect((await list(guest)).items.map((g) => [g.id, g.viewer.isRecipient])).toEqual([
      [created.id, true],
    ]);
    expect((await list(w.owner)).items.map((g) => g.id)).toEqual([created.id]);
    expect((await list(w.first)).items).toEqual([]);

    // Expiry is evaluated on every request, before any sweep has run.
    await h.db.accessPolicy.updateMany({
      where: { environmentId: w.prod, workspaceMembershipId: guestMembership },
      data: {
        createdAt: new Date(Date.now() - 7_200_000),
        expiresAt: new Date(Date.now() - 1000),
      },
    });
    expect(await canList(guest)).toBe(403);

    await worker.sweep(new Date(Date.now() + 3 * 3_600_000));
    expect((await list(w.owner)).items).toEqual([]);
    const history = await list(w.owner, '?status=expired');
    expect(history.items.map((g) => [g.id, g.status, g.remainingSeconds])).toEqual([
      [created.id, 'EXPIRED', 0],
    ]);
    expect(
      await h.db.accessPolicy.count({ where: { workspaceMembershipId: guestMembership } }),
    ).toBe(0);
    expect((await notices(guest)).map((n) => n.type)).toContain('temporary_access.expired');
    expect(
      (await h.db.auditEvent.findMany({ where: { resourceType: 'temporary_access' } })).map(
        (e) => e.action,
      ),
    ).toEqual(expect.arrayContaining(['temporary_access.granted', 'temporary_access.expired']));
  });

  it('revokes early, and a deny still wins over a temporary grant', async () => {
    const { w, guest, guestMembership, path, list, canList, grant } = await setup();
    const created = await api.ok(
      grant({
        workspaceMembershipId: guestMembership,
        roleKey: 'environment-reader',
        durationMinutes: HOUR,
        reason: 'Debugging',
      }),
      201,
      temporaryAccessGrantSchema,
    );
    expect(await canList(guest)).toBe(200);
    expect(await api.fails(api.call(w.author, 'delete', `${path}/${created.id}`), 403)).toBe(
      'FORBIDDEN',
    );
    const other = await world('elsewhere');
    expect(
      await api.fails(
        api.call(other.owner, 'delete', `${other.env(other.prod)}/temporary-access/${created.id}`),
        404,
      ),
    ).toBe('NOT_FOUND');
    await api.ok(api.call(w.owner, 'delete', `${path}/${created.id}`), 204);
    expect(await canList(guest)).toBe(403);
    expect(await api.fails(api.call(w.owner, 'delete', `${path}/${created.id}`), 409)).toBe(
      'TEMPORARY_ACCESS_NOT_ACTIVE',
    );
    const history = await list(w.owner, '?status=revoked');
    expect(history.items.map((g) => [g.status, g.revokedBy?.email])).toEqual([
      ['REVOKED', w.owner.email],
    ]);
    expect((await notices(guest)).map((n) => n.type)).toContain('temporary_access.revoked');

    const lister = await h.db.role.findFirstOrThrow({
      where: { workspaceId: w.ws, key: 'environment-reader' },
    });
    await h.db.accessPolicy.create({
      data: {
        workspaceId: w.ws,
        projectId: w.project,
        environmentId: w.prod,
        workspaceMembershipId: guestMembership,
        roleId: lister.id,
        effect: 'DENY',
      },
    });
    await api.ok(
      grant({
        workspaceMembershipId: guestMembership,
        roleKey: 'environment-writer',
        durationMinutes: HOUR,
        reason: 'Should not beat the deny',
      }),
      201,
    );
    expect(await canList(guest)).not.toBe(200);
  });

  it('turns a request for access into a grant only when someone else approves it', async () => {
    const { w, guest, path, list, canList } = await setup();
    const asked = await api.ok(
      api.call(guest, 'post', `${path}/requests`, {
        roleKey: 'environment-reader',
        durationMinutes: HOUR,
        reason: 'Need to check a value',
      }),
      201,
      requestedTemporaryAccessSchema,
    );
    expect(await canList(guest)).toBe(403);
    const request = await read(w, guest, asked.changeRequestId);
    expect([request.kind, request.status, request.requiredApprovals]).toEqual([
      'ACCESS_GRANT',
      'PENDING_REVIEW',
      1,
    ]);
    expect(request.access?.role.key).toBe('environment-reader');
    expect(await api.fails(act(w, guest, request, 'approve'), 403)).toBe(
      'CHANGE_REQUEST_SELF_REVIEW',
    );
    // Reviewing secret changes does not make someone a granter of access.
    expect(await api.fails(act(w, w.first, request, 'approve'), 403)).toBe('FORBIDDEN');
    expect(await api.fails(act(w, w.owner, request, 'apply'), 409)).toBe(
      'CHANGE_REQUEST_INVALID_STATE',
    );
    expect((await notices(w.owner)).map((n) => n.type)).toContain(
      'change_request.review_requested',
    );
    const done = await api.ok(act(w, w.owner, request, 'approve'), 200, changeRequestSchema);
    expect(done.status).toBe('APPLIED');
    expect(await canList(guest)).toBe(200);
    const mine = await list(guest);
    expect(mine.items.map((g) => [g.changeRequestId, g.grantedBy?.email])).toEqual([
      [request.id, w.owner.email],
    ]);
    // Ending one's own access needs no permission.
    await api.ok(api.call(guest, 'delete', `${path}/${mine.items[0]?.id ?? ''}`), 204);
    expect(await canList(guest)).toBe(403);
  });
});

describe('secret sharing', () => {
  async function setup() {
    const w = await world('share');
    const sharer = h.newUser('share-sharer');
    const sharerMembership = await api.addToProject(w, sharer, 'project-developer');
    await api.grant(w, w.dev, sharerMembership, 'environment-sharer');
    const secret = await api.createSecret(sharer, w.secrets(w.dev), {
      key: 'SHARED_TOKEN',
      value: VALUE,
      type: 'SECRET',
    });
    const create = (body: object, user: TestUser = sharer, secretId = secret.id) =>
      api.call(user, 'post', `${w.secrets(w.dev)}/${secretId}/shares`, body);
    const open = (token: string) => h.api().post('/api/v1/share-links/retrieve').send({ token });
    return { w, sharer, sharerMembership, secret, create, open, shares: `${w.env(w.dev)}/shares` };
  }

  it('shares with a named member who can open it once and gains nothing else', async () => {
    const { w, sharer, secret, create, shares } = await setup();
    const body = { recipientMembershipId: w.outsiderMembership, expiresInMinutes: 30 };
    expect(await api.fails(create(body, w.author), 403)).toBe('FORBIDDEN');
    expect(await api.fails(create(body, w.outsider), 404)).toBe('NOT_FOUND');
    await api.fails(create({ expiresInMinutes: 30 }), 400);
    await api.fails(create({ recipientMembershipId: w.outsiderMembership }), 400);
    await api.fails(create({ ...body, expiresInMinutes: 20_000 }), 400);
    await api.fails(create({ ...body, maxRetrievals: 11 }), 400);
    expect(await api.fails(create({ ...body, recipientMembershipId: w.project }), 422)).toBe(
      'SHARE_RECIPIENT_REQUIRED',
    );

    const share = await api.ok(create(body), 201, createdSecretShareSchema);
    expect([share.mode, share.token, share.path, share.maxRetrievals]).toEqual([
      'RECIPIENT',
      null,
      '/shares',
      1,
    ]);
    expect(JSON.stringify(share)).not.toContain(VALUE);
    expect((await notices(w.outsider)).map((n) => [n.type, n.link])).toEqual([
      ['secret_share.created', '/shares'],
    ]);
    const received = await api.ok(
      api.call(w.outsider, 'get', '/shares/received'),
      200,
      receivedShareListSchema,
    );
    expect(received.items.map((s) => [s.id, s.secretKey, s.remainingRetrievals])).toEqual([
      [share.id, 'SHARED_TOKEN', 1],
    ]);

    const retrieve = (user: TestUser) => api.call(user, 'post', `/shares/${share.id}/retrieve`);
    expect(await api.fails(retrieve(w.first), 404)).toBe('SHARE_NOT_AVAILABLE');
    expect(await api.fails(retrieve(sharer), 404)).toBe('SHARE_NOT_AVAILABLE');
    const response = await retrieve(w.outsider);
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    const opened = retrievedShareSchema.parse(response.body);
    expect([opened.value, opened.key, opened.remainingRetrievals]).toEqual([
      VALUE,
      'SHARED_TOKEN',
      0,
    ]);
    expect(await api.fails(retrieve(w.outsider), 404)).toBe('SHARE_NOT_AVAILABLE');
    // The recipient still cannot reach the secret or its environment.
    expect(
      await api.fails(api.call(w.outsider, 'post', `${w.secrets(w.dev)}/${secret.id}/reveal`), 404),
    ).toBe('NOT_FOUND');

    const detail = await api.ok(
      api.call(sharer, 'get', `${shares}/${share.id}`),
      200,
      secretShareDetailSchema,
    );
    expect(detail.status).toBe('EXHAUSTED');
    expect(detail.accesses.map((a) => [a.outcome, a.reason, a.user?.email]).reverse()).toEqual([
      ['RETRIEVED', null, w.outsider.email],
      ['REFUSED', 'EXHAUSTED', w.outsider.email],
    ]);
    expect((await notices(sharer)).map((n) => n.type)).toContain('secret_share.retrieved');
    expect(await api.fails(api.call(w.author, 'get', `${shares}/${share.id}`), 404)).toBe(
      'NOT_FOUND',
    );
    const listed = await api.ok(api.call(sharer, 'get', shares), 200, secretShareListSchema);
    expect(listed.items.map((s) => s.id)).toEqual([share.id]);
    const everyone = await api.ok(api.call(w.owner, 'get', shares), 200, secretShareListSchema);
    expect(everyone.items.map((s) => s.id)).toEqual([share.id]);
    const stored = await everythingStored();
    expect(stored).not.toContain(VALUE);
    expect(
      (await h.db.auditEvent.findMany({ where: { resourceId: secret.id } })).map((e) => e.action),
    ).toEqual(expect.arrayContaining(['secret.shared', 'secret.share_retrieved']));
  });

  it('issues a link token once, stores only its digest and answers every dead link alike', async () => {
    const { sharer, create, open } = await setup();
    const anonymous = {
      mode: 'LINK',
      requireAuthentication: false,
      expiresInMinutes: 30,
      maxRetrievals: 1,
    };
    expect(await api.fails(create(anonymous), 422)).toBe('SHARE_CONFIRMATION_REQUIRED');
    const confirmed = { ...anonymous, confirmAnonymous: true };
    expect(await api.fails(create(confirmed), 403)).toBe('STEP_UP_REQUIRED');
    await api.stepUp(sharer);
    await api.fails(create({ ...confirmed, expiresInMinutes: 1441 }), 400);
    await api.fails(create({ ...confirmed, maxRetrievals: 4 }), 400);
    const share = await api.ok(create(confirmed), 201, createdSecretShareSchema);
    const token = share.token ?? '';
    expect(token).toMatch(/^evs_[A-Za-z0-9_-]{43}$/);
    expect(share.path).toBe(`/share#${token}`);

    const row = await h.db.secretShare.findUniqueOrThrow({ where: { id: share.id } });
    expect(Buffer.from(row.tokenDigest ?? []).toString('hex')).toBe(
      createHash('sha256').update(token).digest('hex'),
    );
    expect(await everythingStored()).not.toContain(token.slice(4));

    const status = await h.api().post('/api/v1/share-links/inspect').send({ token });
    expect(shareLinkStatusSchema.parse(status.body)).toMatchObject({
      requiresAuthentication: false,
      remainingRetrievals: 1,
    });
    expect(JSON.stringify(status.body)).not.toContain('SHARED_TOKEN');

    const unknown = `evs_${'A'.repeat(43)}`;
    const missing = await open(unknown);
    expect(missing.status).toBe(404);
    await h.api().post('/api/v1/share-links/retrieve').send({ token: 'evs_short' }).expect(400);
    await h.api().post('/api/v1/share-links/retrieve').send({}).expect(400);

    const first = await open(token);
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toContain('no-store');
    expect(retrievedShareSchema.parse(first.body).value).toBe(VALUE);
    const second = await open(token);
    expect(second.status).toBe(404);
    // A used link and one that never existed are indistinguishable.
    const strip = (body: { error: { requestId?: string } }) => ({
      ...body.error,
      requestId: undefined,
    });
    expect(strip(second.body as never)).toEqual(strip(missing.body as never));
    const inspectDead = await h.api().post('/api/v1/share-links/inspect').send({ token });
    expect(inspectDead.status).toBe(404);
    expect(await h.db.secretShareAccess.count({ where: { shareId: share.id } })).toBe(2);
    const audit = await h.db.auditEvent.findFirstOrThrow({
      where: { action: 'secret.share_retrieved' },
    });
    expect(audit.actorUserId).toBeNull();
    expect((audit.metadata as { anonymous?: boolean }).anonymous).toBe(true);
    expect(await everythingStored()).not.toContain(VALUE);
  });

  it('gives the last retrieval to exactly one of several concurrent requests', async () => {
    const { sharer, create, open } = await setup();
    await api.stepUp(sharer);
    const share = await api.ok(
      create({
        mode: 'LINK',
        requireAuthentication: false,
        confirmAnonymous: true,
        expiresInMinutes: 30,
        maxRetrievals: 1,
      }),
      201,
      createdSecretShareSchema,
    );
    const results = await Promise.all(Array.from({ length: 8 }, () => open(share.token ?? '')));
    expect(results.filter((r) => r.status === 200).length).toBe(1);
    expect(results.filter((r) => r.status === 404).length).toBe(7);
    const row = await h.db.secretShare.findUniqueOrThrow({ where: { id: share.id } });
    expect(row.retrievalCount).toBe(1);
    expect(
      await h.db.secretShareAccess.count({ where: { shareId: share.id, outcome: 'RETRIEVED' } }),
    ).toBe(1);
  });

  it('asks for a signed in member when the link says so', async () => {
    const { w, create, open } = await setup();
    const share = await api.ok(
      create({ mode: 'LINK', expiresInMinutes: 30, maxRetrievals: 2 }),
      201,
      createdSecretShareSchema,
    );
    const token = share.token ?? '';
    const anonymous = await open(token);
    expect(anonymous.status).toBe(401);
    const stranger = h.newUser('share-stranger');
    await api.ok(api.call(stranger, 'post', '/workspaces', { name: 'Elsewhere' }), 201);
    const asUser = (user: TestUser) =>
      api.call(user, 'post', '/share-links/retrieve-authenticated', { token });
    expect(await api.fails(asUser(stranger), 404)).toBe('SHARE_NOT_AVAILABLE');
    const opened = await api.ok(asUser(w.outsider), 200, retrievedShareSchema);
    expect([opened.value, opened.remainingRetrievals]).toEqual([VALUE, 1]);
    expect(
      (await h.db.secretShare.findUniqueOrThrow({ where: { id: share.id } })).retrievalCount,
    ).toBe(1);
  });

  it('stops working when revoked, expired, or when its creator loses access', async () => {
    const { w, sharer, sharerMembership, create, shares } = await setup();
    const recipient = { recipientMembershipId: w.outsiderMembership, expiresInMinutes: 30 };
    const retrieve = (id: string) => api.call(w.outsider, 'post', `/shares/${id}/retrieve`);

    const revoked = await api.ok(create(recipient), 201, createdSecretShareSchema);
    expect(await api.fails(api.call(w.author, 'delete', `${shares}/${revoked.id}`), 404)).toBe(
      'NOT_FOUND',
    );
    await api.ok(api.call(sharer, 'delete', `${shares}/${revoked.id}`), 204);
    await api.ok(api.call(sharer, 'delete', `${shares}/${revoked.id}`), 204);
    expect(await api.fails(retrieve(revoked.id), 404)).toBe('SHARE_NOT_AVAILABLE');

    const expired = await api.ok(create(recipient), 201, createdSecretShareSchema);
    await h.db.$transaction(async (tx) => {
      // Expiry is immutable for the application; only the test moves the clock this way.
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.secretShare.update({
        where: { id: expired.id },
        data: {
          createdAt: new Date(Date.now() - 7_200_000),
          expiresAt: new Date(Date.now() - 3_600_000),
        },
      });
    });
    expect(await api.fails(retrieve(expired.id), 404)).toBe('SHARE_NOT_AVAILABLE');
    await worker.sweep(new Date());
    expect((await notices(sharer)).map((n) => n.type)).toContain('secret_share.expired');
    await expect(
      h.db.secretShare.update({
        where: { id: expired.id },
        data: { expiresAt: new Date(Date.now() + 3_600_000) },
      }),
    ).rejects.toThrow();

    const orphaned = await api.ok(create(recipient), 201, createdSecretShareSchema);
    await h.db.accessPolicy.deleteMany({
      where: { environmentId: w.dev, workspaceMembershipId: sharerMembership },
    });
    expect(await api.fails(retrieve(orphaned.id), 404)).toBe('SHARE_NOT_AVAILABLE');
    const refusals = await h.db.secretShareAccess.findMany({ where: { outcome: 'REFUSED' } });
    expect(refusals.map((r) => r.reason).sort()).toEqual([
      'CREATOR_ACCESS_REVOKED',
      'EXPIRED',
      'REVOKED',
    ]);
    expect(await h.db.secretShareAccess.count({ where: { outcome: 'RETRIEVED' } })).toBe(0);
  });

  it('needs a password confirmation on a protected environment and limits repeated opening', async () => {
    const { w, sharer, sharerMembership, create } = await setup();
    await api.grant(w, w.prod, sharerMembership, 'environment-sharer');
    const guarded = await seed(w, 'PROD_TOKEN');
    const body = { recipientMembershipId: w.outsiderMembership, expiresInMinutes: 30 };
    const inProd = () =>
      api.call(sharer, 'post', `${w.secrets(w.prod)}/${guarded.id}/shares`, body);
    expect(await api.fails(inProd(), 403)).toBe('STEP_UP_REQUIRED');
    await api.stepUp(sharer);
    await api.ok(inProd(), 201, createdSecretShareSchema);

    const many = await api.ok(
      create({ ...body, maxRetrievals: 10 }),
      201,
      createdSecretShareSchema,
    );
    const statuses: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      statuses.push((await api.call(w.outsider, 'post', `/shares/${many.id}/retrieve`)).status);
    }
    expect(statuses.slice(0, 10)).toEqual(Array.from({ length: 10 }, () => 200));
    expect(statuses.slice(10)).toEqual([429, 429]);
  });
});
