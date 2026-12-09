import { generateKeyring, LocalKeyProvider } from '@envvault/crypto';
import type { Repositories, WorkspaceChangeRequestRecord } from '@envvault/database';
import { truncateAllTables } from '@envvault/database/testing';
import {
  anyChangeRequestSchema,
  approvalInboxSchema,
  notificationListSchema,
  type WorkspaceChangeRequest,
  workspaceChangeRequestListSchema,
  workspaceChangeRequestSchema,
} from '@envvault/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ChangeRequestsService } from '../src/collaboration/change-requests.service.js';
import { CollaborationWorkerService } from '../src/collaboration/collaboration-worker.service.js';
import {
  NO_KEY_CHANGE_HANDLER,
  type WorkspaceKeyChangeHandler,
} from '../src/collaboration/workspace-requests.js';
import { LifecycleWorkerService } from '../src/lifecycle/lifecycle-worker.service.js';
import { Harness, type TestUser } from './support/harness.js';
import { client } from './support/secrets-world.js';

// Synthetic: stands in for a customer's credential, which must never come back.
const CREDENTIAL = 'synthetic-vault-secret-id-6d2f0a91';
const HOUR = 3_600_000;

/** A stand in for the code that changes keys. It records what it was asked to do. */
class RecordingHandler implements WorkspaceKeyChangeHandler {
  proposed: string[] = [];
  prepared: string[] = [];
  committed: string[] = [];
  discarded: string[] = [];
  failPrepare = false;

  propose(input: { requestId: string; settings: Record<string, unknown> }) {
    this.proposed.push(input.requestId);
    // Only what may be read back; the credential stays here.
    const text = (value: unknown) => (typeof value === 'string' ? value : '');
    return Promise.resolve({
      address: text(input.settings.address),
      keyName: text(input.settings.keyName),
    });
  }

  prepare(record: WorkspaceChangeRequestRecord) {
    if (this.failPrepare) return Promise.reject(new Error('provider refused'));
    this.prepared.push(record.id);
    return Promise.resolve({ marker: record.id });
  }

  async commit(repos: Repositories, record: WorkspaceChangeRequestRecord, prepared: unknown) {
    this.committed.push(record.id);
    // Written in the same transaction as the request's move to APPLIED.
    await repos.audit.appendSystem({
      workspaceId: record.workspaceId,
      action: 'test.key_change_committed',
      outcome: 'SUCCESS',
      resourceType: 'change_request',
      resourceId: record.id,
      metadata: { marker: (prepared as { marker: string }).marker },
    });
  }

  discard(record: { id: string }) {
    this.discarded.push(record.id);
    return Promise.resolve();
  }
}

let h: Harness;
let api: ReturnType<typeof client>;
let worker: CollaborationWorkerService;
let lifecycle: LifecycleWorkerService;
let handler: RecordingHandler;

beforeAll(async () => {
  h = await Harness.start(
    { STEP_UP_RATE_LIMIT: '100' },
    {
      encryption: {
        status: 'ready',
        provider: new LocalKeyProvider(generateKeyring(), { nodeEnv: 'test' }),
      },
    },
  );
  api = client(h);
  worker = h.app.get(CollaborationWorkerService);
  lifecycle = h.app.get(LifecycleWorkerService);
});
afterAll(async () => {
  await h.stop();
});
beforeEach(async () => {
  await truncateAllTables(h.db);
  handler = new RecordingHandler();
  h.app.get(ChangeRequestsService).workspaceRequests.useHandler(handler);
});

const PROPOSAL = {
  provider: 'VAULT_TRANSIT',
  settings: {
    address: 'https://vault.customer.example.test',
    keyName: 'envvault',
    secretId: CREDENTIAL,
  },
  reason: 'Move to our own key',
};

/** A workspace with its owner, an admin and a plain member. */
async function world(label: string) {
  const w = await api.world(label);
  const requests = `/workspaces/${w.ws}/change-requests`;
  const admin = h.newUser(`${label}-admin`);
  await api.join(w.owner, w.ws, admin, 'admin');
  const member = h.newUser(`${label}-member`);
  await api.join(w.owner, w.ws, member);
  return { ...w, requests, admin, member };
}

/** The same, with a second owner: someone else who may change the key. */
async function shared(label: string) {
  const w = await world(label);
  const second = h.newUser(`${label}-second`);
  await makeOwner(w, second);
  return { ...w, second };
}

/** Owners are not invited as such; the role is given to someone who already joined. */
async function makeOwner(w: { ws: string; owner: TestUser }, user: TestUser) {
  const membershipId = await api.join(w.owner, w.ws, user);
  const owner = await h.db.role.findFirstOrThrow({ where: { workspaceId: w.ws, key: 'owner' } });
  await h.db.workspaceMembership.update({
    where: { id: membershipId },
    data: { roleId: owner.id },
  });
}

async function propose(w: { requests: string }, user: TestUser, body: object = PROPOSAL) {
  await api.stepUp(user);
  return api.ok(api.call(user, 'post', w.requests, body), 201, workspaceChangeRequestSchema);
}

const stamp = (r: WorkspaceChangeRequest) => ({
  revision: r.revision,
  proposalDigest: r.proposalDigest,
});
const act = (
  w: { requests: string },
  user: TestUser,
  r: WorkspaceChangeRequest,
  action: string,
  body: object = stamp(r),
) => api.call(user, 'post', `${w.requests}/${r.id}/${action}`, body);
const read = (w: { requests: string }, user: TestUser, id: string) =>
  api.ok(api.call(user, 'get', `${w.requests}/${id}`), 200, workspaceChangeRequestSchema);
const actions = async (id: string) =>
  (
    await h.db.auditEvent.findMany({ where: { resourceId: id }, orderBy: { occurredAt: 'asc' } })
  ).map((e) => e.action);
const notices = async (user: TestUser) =>
  (await api.ok(api.call(user, 'get', '/notifications'), 200, notificationListSchema)).items;
const later = (hours: number) => new Date(Date.now() + hours * HOUR);

describe('workspace key change requests', () => {
  it('offers nothing to change to until a deployment has another key provider', async () => {
    const w = await world('none');
    h.app.get(ChangeRequestsService).workspaceRequests.useHandler(NO_KEY_CHANGE_HANDLER);
    await api.stepUp(w.owner);
    expect(await api.fails(api.call(w.owner, 'post', w.requests, PROPOSAL), 409)).toBe(
      'KEY_CHANGE_NOT_AVAILABLE',
    );
    expect(await h.db.changeRequest.count()).toBe(0);
  });

  it('takes workspace_key:manage and a recent password confirmation to propose', async () => {
    const w = await world('who');
    expect(await api.fails(api.call(w.owner, 'post', w.requests, PROPOSAL), 403)).toBe(
      'STEP_UP_REQUIRED',
    );
    for (const user of [w.admin, w.member]) {
      await api.stepUp(user);
      expect(await api.fails(api.call(user, 'post', w.requests, PROPOSAL), 403)).toBe('FORBIDDEN');
    }
    expect(handler.proposed).toEqual([]);
    // The body is strict: a caller cannot ask for the delay, or to skip review.
    await api.stepUp(w.owner);
    for (const extra of [{ executeAfter: new Date().toISOString() }, { requiredApprovals: 0 }]) {
      const refused = await api.call(w.owner, 'post', w.requests, { ...PROPOSAL, ...extra });
      expect(refused.status).toBe(400);
    }
    expect(await h.db.changeRequest.count()).toBe(0);
  });

  it('needs a decision by someone else who may change the key, bound to the proposal', async () => {
    const w = await shared('two');
    const { second } = w;
    const request = await propose(w, w.owner);
    expect(request).toMatchObject({
      kind: 'WORKSPACE_KEY_CHANGE',
      status: 'PENDING_REVIEW',
      project: null,
      environment: null,
      requiredApprovals: 1,
      approvals: 0,
      executeAfter: null,
      keyChange: {
        provider: 'VAULT_TRANSIT',
        settings: { address: 'https://vault.customer.example.test', keyName: 'envvault' },
      },
      viewer: { isRequester: true, canReview: false, canCancel: true },
    });
    // The union tells the kinds apart, and this one has no project or environment.
    const parsed = anyChangeRequestSchema.parse(request);
    expect(parsed.kind === 'WORKSPACE_KEY_CHANGE' && parsed.project).toBeNull();
    expect((await notices(second)).map((n) => n.type)).toContain('change_request.review_requested');

    expect(await api.fails(act(w, w.owner, request, 'approve'), 403)).toBe(
      'CHANGE_REQUEST_SELF_REVIEW',
    );
    // An admin sees the request and cannot decide it.
    expect((await read(w, w.admin, request.id)).viewer.canReview).toBe(false);
    expect(await api.fails(act(w, w.admin, request, 'approve'), 403)).toBe('FORBIDDEN');
    expect(
      await api.fails(
        act(w, second, request, 'approve', { ...stamp(request), proposalDigest: 'a'.repeat(64) }),
        409,
      ),
    ).toBe('CHANGE_REQUEST_STALE');
    expect((await api.call(w.member, 'get', `${w.requests}/${request.id}`)).status).toBe(404);
    expect((await api.call(w.member, 'get', w.requests)).status).toBe(403);

    const approved = await api.ok(
      act(w, second, request, 'approve'),
      200,
      workspaceChangeRequestSchema,
    );
    expect(approved).toMatchObject({ status: 'APPROVED', approvals: 1 });
    expect(await api.fails(act(w, second, request, 'approve'), 409)).toBe(
      'CHANGE_REQUEST_INVALID_STATE',
    );
    // Approval alone changes no key: a worker carries it out.
    expect(handler.prepared).toEqual([]);

    await worker.sweep(new Date());
    expect(handler.prepared).toEqual([request.id]);
    expect(handler.committed).toEqual([request.id]);
    expect(await read(w, w.owner, request.id)).toMatchObject({
      status: 'APPLIED',
      outcome: { code: null },
    });
    await worker.sweep(later(1));
    expect(handler.committed).toEqual([request.id]);
    expect(await actions(request.id)).toEqual([
      'change_request.created',
      'change_request.review_denied',
      'change_request.review_denied',
      'change_request.approved',
      'change_request.execution_started',
      'test.key_change_committed',
      'encryption.key_change_applied',
    ]);
    expect(handler.discarded).toEqual([]);
  });

  it('keeps the credential out of every answer, the audit trail and notifications', async () => {
    const w = await shared('leak');
    const request = await propose(w, w.owner);
    await api.ok(act(w, w.second, request, 'approve'), 200);
    await worker.sweep(new Date());
    const [list, rows, audit, notifications] = await Promise.all([
      api.ok(api.call(w.admin, 'get', w.requests), 200, workspaceChangeRequestListSchema),
      h.db.changeRequest.findMany(),
      h.db.auditEvent.findMany(),
      h.db.notification.findMany(),
    ]);
    expect(list.items).toHaveLength(1);
    const text = JSON.stringify({ request, list, rows, audit, notifications });
    expect(text).not.toContain(CREDENTIAL);
    expect(text).not.toContain('secretId');
  });

  it('allows one open key change per workspace', async () => {
    const w = await shared('one');
    const request = await propose(w, w.owner);
    await api.stepUp(w.second);
    expect(await api.fails(api.call(w.second, 'post', w.requests, PROPOSAL), 409)).toBe(
      'KEY_CHANGE_IN_PROGRESS',
    );
    await api.ok(act(w, w.second, request, 'reject'), 200);
    expect(handler.discarded).toEqual([request.id]);
    expect((await notices(w.owner)).map((n) => n.type)).toContain('change_request.rejected');
    // A closed request no longer stands in the way.
    expect((await propose(w, w.second)).status).toBe('PENDING_REVIEW');
  });

  it('records a failed change, removes what was stored for it and changes nothing', async () => {
    const w = await shared('fail');
    const request = await propose(w, w.owner);
    await api.ok(act(w, w.second, request, 'approve'), 200);
    handler.failPrepare = true;
    await worker.sweep(new Date());
    expect(await read(w, w.owner, request.id)).toMatchObject({
      status: 'FAILED',
      outcome: { code: 'KEY_CHANGE_FAILED' },
    });
    expect(handler.committed).toEqual([]);
    expect(handler.discarded).toEqual([request.id]);
    expect(await actions(request.id)).toContain('encryption.key_change_failed');
    expect((await notices(w.owner)).map((n) => n.type)).toContain('change_request.failed');
    handler.failPrepare = false;
    await worker.sweep(later(1));
    expect(handler.prepared).toEqual([]);
  });

  it('appears in the inbox of people who may see it, with no project or environment', async () => {
    const w = await shared('inbox');
    const request = await propose(w, w.owner);
    const inbox = (user: TestUser, view: string) =>
      api.ok(
        api.call(user, 'get', `/workspaces/${w.ws}/approvals?view=${view}`),
        200,
        approvalInboxSchema,
      );
    const waiting = await inbox(w.second, 'pending_review');
    expect(waiting.pendingReview).toBe(1);
    expect(waiting.items).toEqual([
      expect.objectContaining({
        source: 'workspace_request',
        id: request.id,
        operation: 'WORKSPACE_KEY_CHANGE',
        project: null,
        environment: null,
        viewer: { isRequester: false, canReview: true },
      }),
    ]);
    expect((await inbox(w.owner, 'requested')).items.map((i) => i.id)).toEqual([request.id]);
    expect((await inbox(w.owner, 'pending_review')).items).toEqual([]);
    expect((await inbox(w.member, 'all')).items).toEqual([]);
  });

  it('expires undecided, and the sweeper removes what was stored for it', async () => {
    const w = await shared('expire');
    const request = await propose(w, w.owner);
    await worker.sweep(later(8 * 24));
    expect((await read(w, w.owner, request.id)).status).toBe('EXPIRED');
    expect(handler.discarded).toEqual([request.id]);
    expect(handler.prepared).toEqual([]);
  });
});

describe('a workspace where nobody else may change the key', () => {
  it('waits 24 hours in place of a second decision, and says so to the owner', async () => {
    const w = await world('solo');
    const request = await propose(w, w.owner);
    expect(request).toMatchObject({ status: 'PENDING_REVIEW', requiredApprovals: 0 });
    const runsAt = new Date(request.executeAfter ?? 0).getTime();
    expect(Math.abs(runsAt - Date.now() - 24 * HOUR)).toBeLessThan(60_000);
    expect(await api.fails(act(w, w.owner, request, 'approve'), 403)).toBe(
      'CHANGE_REQUEST_SELF_REVIEW',
    );
    expect(await actions(request.id)).toEqual([
      'change_request.created',
      'change_request.delay_started',
      'change_request.review_denied',
    ]);

    await lifecycle.tick(new Date());
    await lifecycle.settled();
    const alerts = await h.db.securityAlert.findMany({ where: { workspaceId: w.ws } });
    expect(alerts.map((a) => [a.type, a.severity, a.kind])).toContainEqual([
      'encryption.key_change_pending',
      'CRITICAL',
      'EVENT',
    ]);
    expect((await notices(w.owner)).map((n) => n.type)).toContain('security.alert');

    // Nothing happens before the delay is over.
    await worker.sweep(later(22));
    expect((await read(w, w.owner, request.id)).status).toBe('PENDING_REVIEW');
    expect(handler.prepared).toEqual([]);
    // One reminder within the last hour.
    await worker.sweep(later(23.5));
    await worker.sweep(later(23.6));
    const reminders = (await notices(w.owner)).filter((n) => n.title.includes('within the hour'));
    expect(reminders).toHaveLength(1);
    expect(handler.prepared).toEqual([]);

    await worker.sweep(later(24.1));
    expect(await read(w, w.owner, request.id)).toMatchObject({ status: 'APPLIED', approvals: 0 });
    expect(handler.committed).toEqual([request.id]);
    expect(await actions(request.id)).toEqual([
      'change_request.created',
      'change_request.delay_started',
      'change_request.review_denied',
      'change_request.delay_elapsed',
      'change_request.execution_started',
      'test.key_change_committed',
      'encryption.key_change_applied',
    ]);
  });

  it('can be cancelled during the delay, and then never runs', async () => {
    const w = await world('cancel');
    const request = await propose(w, w.owner);
    const cancelled = await api.ok(
      api.call(w.owner, 'post', `${w.requests}/${request.id}/cancel`),
      200,
      workspaceChangeRequestSchema,
    );
    expect(cancelled.status).toBe('CANCELLED');
    expect(handler.discarded).toEqual([request.id]);
    await worker.sweep(later(25));
    expect(handler.prepared).toEqual([]);
    expect((await read(w, w.owner, request.id)).status).toBe('CANCELLED');
  });

  it('lets someone who gained the permission decide before the delay ends', async () => {
    const w = await world('gained');
    const request = await propose(w, w.owner);
    const arrived = h.newUser('gained-arrived');
    await makeOwner(w, arrived);
    expect((await read(w, arrived, request.id)).viewer.canReview).toBe(true);
    await api.ok(act(w, arrived, request, 'approve'), 200);
    await worker.sweep(later(1));
    expect((await read(w, w.owner, request.id)).status).toBe('APPLIED');
    expect(await actions(request.id)).not.toContain('change_request.delay_elapsed');

    // And such a person can refuse it just the same.
    const other = await propose(w, arrived);
    await api.ok(act(w, w.owner, other, 'reject'), 200);
    await worker.sweep(later(25));
    expect(handler.committed).toEqual([request.id]);
  });

  it('does not run for a proposer who lost the permission during the delay', async () => {
    const w = await world('lost');
    const request = await propose(w, w.owner);
    expect(request.requiredApprovals).toBe(0);
    // Another owner arrives, and the proposer stops being one.
    const arrived = h.newUser('lost-arrived');
    await makeOwner(w, arrived);
    const member = await h.db.role.findFirstOrThrow({
      where: { workspaceId: w.ws, key: 'member' },
    });
    const proposer = await h.db.user.findFirstOrThrow({ where: { email: w.owner.email } });
    await h.db.workspaceMembership.updateMany({
      where: { workspaceId: w.ws, userId: proposer.id },
      data: { roleId: member.id },
    });

    await worker.sweep(later(24.1));
    expect((await read(w, arrived, request.id)).status).toBe('CANCELLED');
    expect(handler.prepared).toEqual([]);
    expect(handler.discarded).toEqual([request.id]);
    const events = await h.db.auditEvent.findMany({
      where: { resourceId: request.id, action: 'change_request.cancelled' },
    });
    expect(events.map((e) => [e.actorType, e.outcome, e.metadata])).toEqual([
      ['SYSTEM', 'FAILURE', { reason: 'requester_not_allowed' }],
    ]);
  });
});
