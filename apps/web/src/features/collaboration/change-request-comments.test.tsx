import type { ChangeRequestComment, ChangeRequestCommentList } from '@envvault/shared';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  createCommentAction: vi.fn(),
  updateCommentAction: vi.fn(),
  deleteCommentAction: vi.fn(),
  setCommentResolvedAction: vi.fn(),
}));
const router = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock('./actions', () => actions);
vi.mock('next/navigation', () => ({ useRouter: () => router }));

const { ChangeRequestComments, CommentBody } = await import('./change-request-comments');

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
const MARKUP =
  '<img src=x onerror="window.pwned = true"><script>window.pwned = true</script> **bold** [x](javascript:alert(1))';

function comment(overrides: Partial<ChangeRequestComment>): ChangeRequestComment {
  return {
    id: '0199f000-0000-7000-8000-0000000000e1',
    parentId: null,
    author: ADA,
    body: 'Looks right to me',
    mentions: [],
    resolvedAt: null,
    resolvedBy: null,
    editedAt: null,
    deletedAt: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    viewer: { canEdit: false, canDelete: false, canResolve: false },
    ...overrides,
  };
}

function renderComments(items: ChangeRequestComment[] | null) {
  const list: ChangeRequestCommentList | null = items && { items, mentionable: [ADA, BO] };
  return render(
    <ChangeRequestComments workspaceId="w" projectId="p" changeRequestId="c" list={list} />,
  );
}

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  router.refresh.mockReset();
});

describe('CommentBody', () => {
  it('shows markup as the characters that were typed', () => {
    const { container } = render(<CommentBody body={MARKUP} />);
    const body = screen.getByTestId('comment-body');
    expect(body.textContent).toBe(MARKUP);
    expect(body.children).toHaveLength(0);
    expect(container.querySelector('img, script, a, strong')).toBeNull();
    expect((window as unknown as { pwned?: boolean }).pwned).toBeUndefined();
  });

  it('keeps line breaks as text', () => {
    render(<CommentBody body={'first\nsecond'} />);
    expect(screen.getByTestId('comment-body').textContent).toBe('first\nsecond');
  });
});

describe('ChangeRequestComments', () => {
  it('warns against pasting values and threads replies under their parent', () => {
    renderComments([
      comment({}),
      comment({
        id: '0199f000-0000-7000-8000-0000000000e2',
        parentId: '0199f000-0000-7000-8000-0000000000e1',
        author: BO,
        body: MARKUP,
      }),
    ]);
    expect(screen.getByText(/Never paste secret values here/)).toBeInTheDocument();
    const replies = screen.getByRole('list', { name: 'Replies to Ada' });
    const reply = within(replies).getByRole('article', { name: 'Comment by Bo' });
    expect(within(reply).getByTestId('comment-body').textContent).toBe(MARKUP);
    expect(document.querySelector('script, img')).toBeNull();
    // Replies do not nest further.
    expect(within(reply).queryByRole('button', { name: 'Reply' })).not.toBeInTheDocument();
  });

  it('offers only the actions the API allows and hides deleted text', () => {
    renderComments([
      comment({ viewer: { canEdit: true, canDelete: true, canResolve: true } }),
      comment({
        id: '0199f000-0000-7000-8000-0000000000e3',
        author: BO,
        body: null,
        deletedAt: '2026-12-02T10:00:00.000Z',
      }),
    ]);
    const own = screen.getByRole('article', { name: 'Comment by Ada' });
    for (const name of ['Reply', 'Edit', 'Resolve', 'Delete']) {
      expect(within(own).getByRole('button', { name })).toBeInTheDocument();
    }
    const gone = screen.getByRole('article', { name: 'Comment by Bo' });
    expect(within(gone).getByText('This comment was deleted.')).toBeInTheDocument();
    expect(within(gone).queryByRole('button')).not.toBeInTheDocument();
  });

  it('adds a comment with the people picked from the mention list', async () => {
    const user = userEvent.setup();
    actions.createCommentAction.mockResolvedValue({ ok: true, data: comment({}) });
    renderComments([]);
    expect(screen.getByText('No comments yet.')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Add a comment'), 'Please check the rotation date');
    await user.selectOptions(screen.getByLabelText('Mention someone'), BO.id);
    expect(
      within(screen.getByRole('list', { name: 'People mentioned' })).getByText('Bo'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Comment' }));
    await waitFor(() => {
      expect(actions.createCommentAction).toHaveBeenCalledWith('w', 'p', 'c', {
        body: 'Please check the rotation date',
        mentions: [BO.id],
      });
    });
    await waitFor(() => {
      expect(router.refresh).toHaveBeenCalled();
    });
  });

  it('replies, resolves and reports a refused comment', async () => {
    const user = userEvent.setup();
    actions.createCommentAction.mockResolvedValue({
      ok: false,
      message: 'This request has reached its comment limit.',
    });
    actions.setCommentResolvedAction.mockResolvedValue({ ok: true, data: comment({}) });
    renderComments([comment({ viewer: { canEdit: false, canDelete: false, canResolve: true } })]);
    const thread = screen.getByRole('article', { name: 'Comment by Ada' });
    await user.click(within(thread).getByRole('button', { name: 'Resolve' }));
    await waitFor(() => {
      expect(actions.setCommentResolvedAction).toHaveBeenCalledWith(
        'w',
        'p',
        'c',
        '0199f000-0000-7000-8000-0000000000e1',
        true,
      );
    });
    await user.click(within(thread).getByRole('button', { name: 'Reply' }));
    await user.type(within(thread).getByLabelText('Reply to Ada'), 'Agreed');
    await user.click(within(thread).getByRole('button', { name: 'Reply' }));
    await waitFor(() => {
      expect(actions.createCommentAction).toHaveBeenCalledWith('w', 'p', 'c', {
        body: 'Agreed',
        parentId: '0199f000-0000-7000-8000-0000000000e1',
        mentions: [],
      });
    });
    expect(await within(thread).findByRole('alert')).toHaveTextContent('comment limit');
  });

  it('says so when the comments could not be loaded', () => {
    renderComments(null);
    expect(screen.getByRole('alert')).toHaveTextContent('could not be loaded');
  });
});
