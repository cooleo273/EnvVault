import type {
  ChangeRequestComment,
  ChangeRequestItem,
  ChangeRequestSummary,
} from '@envvault/shared';
import { describe, expect, it } from 'vitest';
import {
  activityLabel,
  describeItem,
  durationOptions,
  formatDuration,
  formatRemaining,
  operationLabel,
  parseView,
  requestStatus,
  shareExpiryOptions,
  shareMaxRetrievals,
  threadComments,
  toInboxItem,
} from './format';

const USER = {
  id: '0199f000-0000-7000-8000-0000000000a1',
  email: 'a@example.test',
  displayName: null,
};

function comment(id: string, parentId: string | null): ChangeRequestComment {
  return {
    id,
    parentId,
    author: USER,
    body: id,
    mentions: [],
    resolvedAt: null,
    resolvedBy: null,
    editedAt: null,
    deletedAt: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    viewer: { canEdit: false, canDelete: false, canResolve: false },
  };
}

function item(overrides: Partial<ChangeRequestItem>): ChangeRequestItem {
  return {
    id: '0199f000-0000-7000-8000-0000000000d1',
    operation: 'UPDATE',
    key: 'API_TOKEN',
    secretId: '0199f000-0000-7000-8000-000000000001',
    type: 'SECRET',
    changesValue: false,
    expectedRevision: null,
    targetVersion: null,
    metadataFields: [],
    renamedTo: null,
    ...overrides,
  };
}

describe('durations', () => {
  it('writes minutes, hours and days in words', () => {
    expect(formatDuration(1)).toBe('1 minute');
    expect(formatDuration(45)).toBe('45 minutes');
    expect(formatDuration(60)).toBe('1 hour');
    expect(formatDuration(90)).toBe('1 hour 30 minutes');
    expect(formatDuration(1440)).toBe('1 day');
    expect(formatDuration(1500)).toBe('1 day 1 hour');
    expect(formatDuration(10_080)).toBe('7 days');
  });

  it('describes the time a grant has left', () => {
    expect(formatRemaining(0)).toBe('Ended');
    expect(formatRemaining(30)).toBe('Less than a minute left');
    expect(formatRemaining(3_700)).toBe('1 hour 1 minute left');
  });

  it('offers only durations within the limit and always the limit itself', () => {
    expect(durationOptions(120).map((o) => o.minutes)).toEqual([15, 30, 60, 120]);
    expect(durationOptions(60).map((o) => o.minutes)).toEqual([15, 30, 60]);
    expect(durationOptions(15).map((o) => o.minutes)).toEqual([15]);
  });

  it('keeps an anonymous link within a day and three retrievals', () => {
    expect(Math.max(...shareExpiryOptions(true).map((o) => o.minutes))).toBe(1440);
    expect(Math.max(...shareExpiryOptions(false).map((o) => o.minutes))).toBe(10_080);
    expect(Math.min(...shareExpiryOptions(false).map((o) => o.minutes))).toBeGreaterThanOrEqual(5);
    expect(shareMaxRetrievals(true)).toBe(3);
    expect(shareMaxRetrievals(false)).toBe(10);
  });
});

describe('threadComments', () => {
  it('nests replies one level under their parent and keeps the order', () => {
    const threads = threadComments([
      comment('a', null),
      comment('a1', 'a'),
      comment('b', null),
      comment('a2', 'a'),
    ]);
    expect(threads.map((t) => [t.comment.id, t.replies.map((r) => r.id)])).toEqual([
      ['a', ['a1', 'a2']],
      ['b', []],
    ]);
  });

  it('keeps a reply whose parent is missing', () => {
    expect(threadComments([comment('orphan', 'gone')]).map((t) => t.comment.id)).toEqual([
      'orphan',
    ]);
  });
});

describe('describeItem', () => {
  it('says what an item does without any value', () => {
    expect(describeItem(item({ changesValue: true, expectedRevision: 4 }))).toEqual({
      verb: 'Update',
      facts: ['Changes value', 'Written against revision 4'],
    });
    expect(
      describeItem(item({ operation: 'ROLLBACK', changesValue: true, targetVersion: 2 })).facts,
    ).toEqual(['Changes value', 'Back to version 2']);
    expect(
      describeItem(
        item({
          operation: 'METADATA',
          metadataFields: ['key', 'isRequired', 'tags'],
          renamedTo: 'API_KEY',
        }),
      ),
    ).toEqual({
      verb: 'Edit details',
      facts: ['Renamed to API_KEY', 'Sets required flag, tags'],
    });
    expect(describeItem(item({ operation: 'DELETE' }))).toEqual({ verb: 'Delete', facts: [] });
  });
});

describe('labels and views', () => {
  it('falls back to the default view for anything unknown', () => {
    expect(parseView('approved', 'pending_review')).toBe('approved');
    expect(parseView('nonsense', 'pending_review')).toBe('pending_review');
    expect(parseView(undefined, 'all')).toBe('all');
  });

  it('labels known operations and activity and stays readable for new ones', () => {
    expect(operationLabel('ACCESS_GRANT')).toBe('Temporary access');
    expect(operationLabel('SOMETHING_NEW')).toBe('something new');
    expect(activityLabel('change_request.approved')).toBe('Approved');
    expect(activityLabel('change_request.something_else')).toBe('Something else');
  });

  it('words a rotation request as released, not applied', () => {
    expect(operationLabel('SECRET_ROTATION')).toBe('Credential rotation');
    expect(requestStatus('SECRET_ROTATION', 'APPLIED')).toEqual({
      label: 'Approved and released',
      tone: 'success',
    });
    expect(requestStatus('SECRET_ROTATION', 'PENDING_REVIEW').label).toBe('Pending review');
    expect(requestStatus('SECRET_CHANGE', 'APPLIED').label).toBe('Applied');
    expect(activityLabel('change_request.applied', 'SECRET_ROTATION')).toBe(
      'Approved and released',
    );
    expect(activityLabel('change_request.applied', 'SECRET_CHANGE')).toBe('Applied');
  });

  it('turns a project list row into an inbox row with its link', () => {
    const summary = {
      id: '0199f000-0000-7000-8000-0000000000c1',
      kind: 'SECRET_CHANGE',
      status: 'PENDING_REVIEW',
      title: 'Rotate token',
      workspaceId: 'ws',
      project: { id: 'pr', name: 'Payments' },
      environment: { id: 'en', name: 'Production', isProtected: true },
      requestedBy: USER,
      requiredApprovals: 2,
      approvals: 1,
      createdAt: '2026-12-01T10:00:00.000Z',
      expiresAt: null,
      viewer: { isRequester: true, canReview: false },
    } as unknown as ChangeRequestSummary;
    expect(toInboxItem(summary)).toMatchObject({
      source: 'change_request',
      operation: 'SECRET_CHANGE',
      link: '/workspaces/ws/projects/pr/change-requests/0199f000-0000-7000-8000-0000000000c1',
      approvals: 1,
      requiredApprovals: 2,
      viewer: { isRequester: true, canReview: false },
    });
  });
});
