import type { ChangeRequest } from '@envvault/shared';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  applyChangeRequestAction: vi.fn(),
  cancelChangeRequestAction: vi.fn(),
  decideChangeRequestAction: vi.fn(),
  reviewerOptionsAction: vi.fn(),
  setReviewersAction: vi.fn(),
  submitChangeRequestAction: vi.fn(),
  updateChangeRequestAction: vi.fn(),
}));
const secretActions = vi.hoisted(() => ({ confirmPasswordAction: vi.fn() }));
const router = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock('./actions', () => actions);
vi.mock('@/features/secrets/actions', () => secretActions);
vi.mock('next/navigation', () => ({ useRouter: () => router }));

const { ChangeRequestDetail, nextStep } = await import('./change-request-detail');

const ADA = {
  id: '0199f000-0000-7000-8000-0000000000a1',
  email: 'ada@example.test',
  displayName: 'Ada',
};
const BO = {
  id: '0199f000-0000-7000-8000-0000000000a2',
  email: 'bo@example.test',
  displayName: 'Bo',
};
const DIGEST = 'ab'.repeat(32);
const NOBODY = {
  isRequester: false,
  isAssigned: false,
  hasDecided: false,
  canReview: false,
  canApply: false,
  canCancel: false,
  canEdit: false,
};

function request(overrides: Partial<ChangeRequest> = {}): ChangeRequest {
  return {
    id: '0199f000-0000-7000-8000-0000000000c1',
    kind: 'SECRET_CHANGE',
    status: 'PENDING_REVIEW',
    title: 'Rotate the API token',
    description: 'Scheduled <b>rotation</b>',
    revision: 2,
    proposalDigest: DIGEST,
    workspaceId: 'w',
    project: { id: 'p', name: 'Payments' },
    environment: { id: 'e', name: 'Production', isProtected: true },
    requestedBy: ADA,
    requiredApprovals: 2,
    approvals: 1,
    summary: { counts: { UPDATE: 1 }, keys: ['API_TOKEN'], truncated: false },
    commentCount: 0,
    expiresAt: '2026-12-20T10:00:00.000Z',
    createdAt: '2026-12-06T10:00:00.000Z',
    updatedAt: '2026-12-06T10:00:00.000Z',
    submittedAt: '2026-12-06T10:00:00.000Z',
    appliedAt: null,
    closedAt: null,
    viewer: NOBODY,
    items: [
      {
        id: '0199f000-0000-7000-8000-0000000000d1',
        operation: 'UPDATE',
        key: 'API_TOKEN',
        secretId: '0199f000-0000-7000-8000-000000000001',
        type: 'SECRET',
        changesValue: true,
        expectedRevision: 4,
        targetVersion: null,
        metadataFields: [],
        renamedTo: null,
      },
    ],
    snapshot: null,
    rotation: null,
    access: null,
    reviewers: [
      { user: BO, assignedAt: '2026-12-06T10:00:00.000Z', decision: 'APPROVED', eligible: true },
    ],
    decisions: [
      {
        id: '0199f000-0000-7000-8000-0000000000d2',
        reviewer: BO,
        decision: 'APPROVED',
        comment: 'Fine by me',
        revision: 1,
        current: false,
        createdAt: '2026-12-06T11:00:00.000Z',
      },
      {
        id: '0199f000-0000-7000-8000-0000000000d3',
        reviewer: BO,
        decision: 'APPROVED',
        comment: null,
        revision: 2,
        current: true,
        createdAt: '2026-12-06T12:00:00.000Z',
      },
    ],
    appliedBy: null,
    outcome: null,
    ...overrides,
  };
}

function renderDetail(value: ChangeRequest) {
  return render(<ChangeRequestDetail workspaceId="w" request={value} activity={{ items: [] }} />);
}

beforeEach(() => {
  for (const fn of [...Object.values(actions), ...Object.values(secretActions)]) fn.mockReset();
  router.refresh.mockReset();
});

describe('ChangeRequestDetail', () => {
  it('shows what is proposed, who decided and what is still missing, never a value', () => {
    renderDetail(request());
    expect(screen.getByRole('heading', { name: 'Rotate the API token' })).toBeInTheDocument();
    expect(screen.getByTestId('change-request-status')).toHaveTextContent('Pending review');
    expect(screen.getByTestId('approval-count')).toHaveTextContent('1 of 2');
    expect(screen.getByText(/Needs 1 more approval before it can be applied/)).toBeInTheDocument();
    expect(screen.getByText('Protected')).toBeInTheDocument();
    expect(screen.getByText('Scheduled <b>rotation</b>')).toBeInTheDocument();
    const changes = screen.getByRole('list', { name: 'Proposed changes' });
    expect(within(changes).getByText('API_TOKEN')).toBeInTheDocument();
    expect(within(changes).getByText(/Changes value/)).toBeInTheDocument();
    const decisions = screen.getByRole('list', { name: 'Decisions' });
    expect(within(decisions).getByText('Superseded, revision 1')).toBeInTheDocument();
    expect(within(decisions).getByText('Fine by me')).toBeInTheDocument();
  });

  it('offers no action the API did not allow', () => {
    renderDetail(request());
    for (const name of ['Approve', 'Reject', 'Apply', 'Edit', 'Set reviewers', 'Cancel request']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
  });

  it('sends the revision and digest on screen with an approval', async () => {
    const user = userEvent.setup();
    actions.decideChangeRequestAction.mockResolvedValue({ ok: true, data: request() });
    renderDetail(request({ viewer: { ...NOBODY, canReview: true } }));
    expect(screen.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog', { name: 'Approve this request' });
    await user.type(within(dialog).getByLabelText(/^Comment/), 'Checked the plan');
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(actions.decideChangeRequestAction).toHaveBeenCalledWith(
        'w',
        'p',
        '0199f000-0000-7000-8000-0000000000c1',
        'approve',
        { revision: 2, proposalDigest: DIGEST, comment: 'Checked the plan' },
      );
    });
    await waitFor(() => {
      expect(router.refresh).toHaveBeenCalled();
    });
  });

  it('keeps the reject dialog open and reloads when the proposal moved on', async () => {
    const user = userEvent.setup();
    actions.decideChangeRequestAction.mockResolvedValue({
      ok: false,
      code: 'CHANGE_REQUEST_STALE',
      message: 'The proposal changed since you opened it.',
    });
    renderDetail(request({ viewer: { ...NOBODY, canReview: true } }));
    await user.click(screen.getByRole('button', { name: 'Reject' }));
    const dialog = await screen.findByRole('dialog', { name: 'Reject this request' });
    await user.click(within(dialog).getByRole('button', { name: 'Reject' }));
    expect(await within(dialog).findByText(/proposal changed/)).toBeInTheDocument();
    expect(actions.decideChangeRequestAction.mock.calls[0]?.[3]).toBe('reject');
    expect(router.refresh).toHaveBeenCalled();
  });

  it('applies after confirmation, asking for the password when the API wants it', async () => {
    const user = userEvent.setup();
    const approved = request({
      status: 'APPROVED',
      approvals: 2,
      viewer: { ...NOBODY, canApply: true },
    });
    actions.applyChangeRequestAction
      .mockResolvedValueOnce({ ok: false, code: 'STEP_UP_REQUIRED', message: 'Confirm.' })
      .mockResolvedValueOnce({ ok: true, data: { ...approved, status: 'APPLIED' } });
    secretActions.confirmPasswordAction.mockResolvedValue({ ok: true, data: undefined });
    renderDetail(approved);
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Apply this request?' });
    await user.click(within(confirm).getByRole('button', { name: 'Apply' }));
    const stepUp = await screen.findByRole('dialog', { name: 'Confirm your password' });
    await user.type(within(stepUp).getByLabelText(/^Password/), 'synthetic-password');
    await user.click(within(stepUp).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(actions.applyChangeRequestAction).toHaveBeenCalledTimes(2);
    });
    expect(actions.applyChangeRequestAction).toHaveBeenLastCalledWith(
      'w',
      'p',
      '0199f000-0000-7000-8000-0000000000c1',
      { revision: 2, proposalDigest: DIGEST },
    );
    await waitFor(() => {
      expect(router.refresh).toHaveBeenCalled();
    });
  });

  it('shows the outcome with its conflicts, and the access a request asks for', () => {
    const { unmount } = renderDetail(
      request({
        status: 'CONFLICTED',
        outcome: {
          code: 'CHANGE_REQUEST_CONFLICT',
          message: 'A variable changed since this was proposed',
          applied: 0,
          conflicts: ['API_TOKEN'],
        },
      }),
    );
    const outcome = screen.getByTestId('outcome');
    expect(outcome).toHaveTextContent('CHANGE_REQUEST_CONFLICT');
    expect(outcome).toHaveTextContent('API_TOKEN');
    unmount();

    renderDetail(
      request({
        kind: 'ACCESS_GRANT',
        items: [],
        access: {
          user: ADA,
          role: { key: 'environment-reader', name: 'Secret reader', permissions: ['secret:read'] },
          durationMinutes: 90,
          reason: 'Need to check a value',
        },
      }),
    );
    expect(screen.getByText('1 hour 30 minutes')).toBeInTheDocument();
    expect(screen.getByText('secret:read')).toBeInTheDocument();
    expect(screen.getByText('Need to check a value')).toBeInTheDocument();
  });

  it('lets the requester submit a draft and set reviewers', async () => {
    const user = userEvent.setup();
    actions.submitChangeRequestAction.mockResolvedValue({ ok: true, data: request() });
    actions.reviewerOptionsAction.mockResolvedValue({ ok: true, data: { items: [ADA, BO] } });
    actions.setReviewersAction.mockResolvedValue({ ok: true, data: request() });
    renderDetail(
      request({
        status: 'DRAFT',
        viewer: { ...NOBODY, isRequester: true, canEdit: true, canCancel: true },
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Submit for review' }));
    await waitFor(() => {
      expect(actions.submitChangeRequestAction).toHaveBeenCalledWith(
        'w',
        'p',
        '0199f000-0000-7000-8000-0000000000c1',
      );
    });
    await user.click(screen.getByRole('button', { name: 'Set reviewers' }));
    const dialog = await screen.findByRole('dialog', { name: 'Set reviewers' });
    expect(await within(dialog).findByRole('checkbox', { name: /Bo/ })).toBeChecked();
    await user.click(within(dialog).getByRole('checkbox', { name: /Ada/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Save reviewers' }));
    await waitFor(() => {
      expect(actions.setReviewersAction).toHaveBeenCalledWith(
        'w',
        'p',
        '0199f000-0000-7000-8000-0000000000c1',
        { reviewerIds: [BO.id, ADA.id] },
      );
    });
  });
});

describe('ChangeRequestDetail for a credential rotation', () => {
  const rotation = (overrides: Partial<ChangeRequest> = {}) =>
    request({
      kind: 'SECRET_ROTATION',
      title: 'Rotate API_TOKEN',
      description: null,
      items: [],
      summary: { counts: { SECRET_ROTATION: 1 }, keys: ['API_TOKEN'], truncated: false },
      ...overrides,
    });

  it('names the credential and links to the rotation instead of listing a diff', () => {
    render(
      <ChangeRequestDetail
        workspaceId="w"
        request={rotation()}
        activity={{ items: [] }}
        rotationLink={{ href: '/workspaces/w/rotation', label: 'View the rotation' }}
      />,
    );
    expect(screen.getByText('Credential rotation', { selector: 'span' })).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Proposed changes' })).not.toBeInTheDocument();
    const section = screen.getByTestId('rotation-request');
    expect(within(section).getByText('API_TOKEN')).toBeInTheDocument();
    expect(within(section).getByRole('link', { name: 'View the rotation' })).toHaveAttribute(
      'href',
      '/workspaces/w/rotation',
    );
    expect(screen.getByText(/nobody applies it by hand/)).toBeInTheDocument();
  });

  it('never offers Apply, whatever the viewer flags say', () => {
    renderDetail(rotation({ status: 'APPROVED', viewer: { ...NOBODY, canApply: true } }));
    expect(screen.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();
  });

  it('words the applied state as approved and released', () => {
    renderDetail(rotation({ status: 'APPLIED', appliedAt: '2026-12-07T10:00:00.000Z' }));
    expect(screen.getByTestId('change-request-status')).toHaveTextContent('Approved and released');
    expect(screen.getByText('Released')).toBeInTheDocument();
    expect(screen.getByText(/the rotation was released to run/)).toBeInTheDocument();
  });
});

describe('nextStep', () => {
  it('counts the approvals still missing', () => {
    expect(nextStep(request({ approvals: 0 }))).toContain('Needs 2 more approvals');
    expect(nextStep(request({ status: 'APPROVED', approvals: 2 }))).toContain('can apply it now');
  });
});
