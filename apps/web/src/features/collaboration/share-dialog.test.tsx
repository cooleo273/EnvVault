import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  createShareAction: vi.fn(),
  shareRecipientsAction: vi.fn(),
}));
const secretActions = vi.hoisted(() => ({ confirmPasswordAction: vi.fn() }));

vi.mock('./actions', () => actions);
vi.mock('@/features/secrets/actions', () => secretActions);

const { ShareDialog } = await import('./share-dialog');

const MEMBERSHIP = '0199f000-0000-7000-8000-0000000000b1';
const TOKEN = `evs_${'b'.repeat(43)}`;
const SHARE = {
  id: '0199f000-0000-7000-8000-0000000000f1',
  mode: 'LINK',
  status: 'ACTIVE',
  secret: { id: 's', key: 'API_TOKEN' },
  environmentId: 'e',
  version: 2,
  recipient: null,
  requireAuthentication: false,
  maxRetrievals: 1,
  retrievalCount: 0,
  note: null,
  createdBy: null,
  createdAt: '2026-12-08T10:00:00.000Z',
  expiresAt: '2026-12-08T11:00:00.000Z',
  revokedAt: null,
  lastRetrievedAt: null,
  viewer: { canRevoke: true },
  token: TOKEN,
  path: `/share#${TOKEN}`,
};

function renderDialog() {
  const onOpenChange = vi.fn();
  render(
    <ShareDialog
      workspaceId="w"
      projectId="p"
      environmentId="e"
      secret={{ id: 's', key: 'API_TOKEN' }}
      open
      onOpenChange={onOpenChange}
    />,
  );
  return onOpenChange;
}

beforeEach(() => {
  for (const fn of [...Object.values(actions), ...Object.values(secretActions)]) fn.mockReset();
  actions.shareRecipientsAction.mockResolvedValue({
    ok: true,
    data: {
      items: [
        {
          workspaceMembershipId: MEMBERSHIP,
          user: { id: 'u', email: 'bo@example.test', displayName: 'Bo' },
        },
      ],
    },
  });
});

describe('ShareDialog', () => {
  it('shares with a named recipient by default', async () => {
    const user = userEvent.setup();
    actions.createShareAction.mockResolvedValue({
      ok: true,
      data: {
        ...SHARE,
        mode: 'RECIPIENT',
        requireAuthentication: true,
        token: null,
        path: '/shares',
        recipient: { id: 'u', email: 'bo@example.test', displayName: 'Bo' },
      },
    });
    renderDialog();
    const dialog = await screen.findByRole('dialog', { name: 'Share API_TOKEN' });
    expect(within(dialog).getByRole('radio', { name: 'Named recipient' })).toBeChecked();
    await user.click(within(dialog).getByRole('button', { name: 'Share' }));
    expect(within(dialog).getByText('Choose who receives this value')).toBeInTheDocument();
    expect(actions.createShareAction).not.toHaveBeenCalled();

    await user.selectOptions(await within(dialog).findByLabelText(/^Recipient/), MEMBERSHIP);
    await user.click(within(dialog).getByRole('button', { name: 'Share' }));
    await waitFor(() => {
      expect(actions.createShareAction).toHaveBeenCalledWith('w', 'p', 'e', 's', {
        mode: 'RECIPIENT',
        expiresInMinutes: 60,
        maxRetrievals: 1,
        recipientMembershipId: MEMBERSHIP,
      });
    });
    expect(await screen.findByTestId('share-created')).toHaveTextContent(
      'Bo can now open API_TOKEN',
    );
  });

  it('makes an anonymous link only after an explicit confirmation and shows it once', async () => {
    const user = userEvent.setup();
    actions.createShareAction.mockResolvedValue({ ok: true, data: SHARE });
    const onOpenChange = renderDialog();
    const dialog = await screen.findByRole('dialog', { name: 'Share API_TOKEN' });
    await user.click(within(dialog).getByRole('radio', { name: 'Link' }));
    const signIn = within(dialog).getByRole('switch', { name: 'Requires sign in' });
    expect(signIn).toHaveAttribute('aria-checked', 'true');
    await user.click(signIn);
    expect(
      within(dialog).getByText('Anyone who has this link can read the value'),
    ).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/^Maximum retrievals/)).toHaveAttribute('max', '3');

    await user.click(within(dialog).getByRole('button', { name: 'Create link' }));
    expect(actions.createShareAction).not.toHaveBeenCalled();
    expect(within(dialog).getByRole('alert')).toHaveTextContent('anyone holding the link');

    await user.click(within(dialog).getByRole('checkbox', { name: /works without signing in/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Create link' }));
    await waitFor(() => {
      expect(actions.createShareAction).toHaveBeenCalledWith('w', 'p', 'e', 's', {
        mode: 'LINK',
        expiresInMinutes: 60,
        maxRetrievals: 1,
        requireAuthentication: false,
        confirmAnonymous: true,
      });
    });

    const created = await screen.findByRole('dialog', { name: 'Share link created' });
    expect(within(created).getByRole('alert')).toHaveTextContent('cannot be shown again');
    expect(within(created).getByRole('textbox', { name: 'Share link' })).toHaveValue(
      `${window.location.origin}/share#${TOKEN}`,
    );
    expect(window.location.href).not.toContain(TOKEN);
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);

    await user.click(within(created).getByRole('button', { name: 'Done' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('asks for the password when the API wants a step up, then tries again', async () => {
    const user = userEvent.setup();
    actions.createShareAction
      .mockResolvedValueOnce({ ok: false, code: 'STEP_UP_REQUIRED', message: 'Confirm.' })
      .mockResolvedValueOnce({ ok: true, data: { ...SHARE, requireAuthentication: true } });
    secretActions.confirmPasswordAction.mockResolvedValue({ ok: true, data: undefined });
    renderDialog();
    const dialog = await screen.findByRole('dialog', { name: 'Share API_TOKEN' });
    await user.click(within(dialog).getByRole('radio', { name: 'Link' }));
    await user.click(within(dialog).getByRole('button', { name: 'Create link' }));

    const stepUp = await screen.findByRole('dialog', { name: 'Confirm your password' });
    await user.type(within(stepUp).getByLabelText(/^Password/), 'synthetic-password');
    await user.click(within(stepUp).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('dialog', { name: 'Share link created' })).toBeInTheDocument();
    expect(actions.createShareAction).toHaveBeenCalledTimes(2);
  });
});
