import type { WorkspaceChangeRequest, WorkspaceEncryption } from '@envvault/shared';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  checkKeyProviderAction: vi.fn(),
  proposeKeyChangeAction: vi.fn(),
  rotateWorkspaceKeyAction: vi.fn(),
  decideKeyChangeAction: vi.fn(),
}));
const secrets = vi.hoisted(() => ({ confirmPasswordAction: vi.fn() }));
const router = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock('./actions', () => actions);
vi.mock('@/features/secrets/actions', () => secrets);
vi.mock('next/navigation', () => ({ useRouter: () => router }));

const { EncryptionPanel } = await import('./encryption-panel');
const { providerBanner, settingRows, transitSettings, transitSetup, EMPTY_TRANSIT_FORM } =
  await import('./format');

const W = '0199f000-0000-7000-8000-0000000000a1';
// Synthetic. Neither opens anything.
const SECRET_ID = 'synthetic-secret-id-4d1f';
const ROLE_ID = 'synthetic-role-id-93ab';

function encryption(overrides: Partial<WorkspaceEncryption> = {}): WorkspaceEncryption {
  return {
    mode: 'workspace_keys',
    provider: 'PLATFORM',
    settings: {},
    status: 'ACTIVE',
    lastCheckedAt: '2026-12-01T10:00:00.000Z',
    lastErrorCode: null,
    keyVersions: 1,
    activeKeyVersion: 1,
    envelopesToRewrap: 0,
    previousWrappingExpiresAt: null,
    openChangeRequestId: null,
    can: { manage: true },
    ...overrides,
  };
}

function request(overrides: Partial<WorkspaceChangeRequest> = {}): WorkspaceChangeRequest {
  return {
    id: '0199f000-0000-7000-8000-0000000000b1',
    kind: 'WORKSPACE_KEY_CHANGE',
    status: 'PENDING_REVIEW',
    title: 'Change the workspace key',
    description: 'Compliance asks for our own key',
    revision: 1,
    proposalDigest: 'a'.repeat(64),
    workspaceId: W,
    project: null,
    environment: null,
    requestedBy: { id: W, email: 'ada@example.test', displayName: 'Ada' },
    requiredApprovals: 1,
    approvals: 0,
    keyChange: {
      provider: 'VAULT_TRANSIT',
      settings: { address: 'https://vault.example.test', keyName: 'envvault', auth: 'approle' },
    },
    executeAfter: null,
    decisions: [],
    appliedBy: null,
    outcome: null,
    expiresAt: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    submittedAt: '2026-12-01T10:00:00.000Z',
    appliedAt: null,
    closedAt: null,
    viewer: { isRequester: false, hasDecided: false, canReview: true, canCancel: false },
    ...overrides,
  };
}

const OPTIONS = [
  {
    provider: 'PLATFORM' as const,
    name: 'EnvVault platform key',
    description: 'Managed by this EnvVault.',
    available: true,
    unavailableReason: null,
    current: true,
  },
  {
    provider: 'VAULT_TRANSIT' as const,
    name: 'Vault or OpenBao Transit',
    description: 'A key in your own server.',
    available: true,
    unavailableReason: null,
    current: false,
  },
];

function renderPanel(props: Partial<Parameters<typeof EncryptionPanel>[0]> = {}) {
  return render(
    <EncryptionPanel
      workspaceId={W}
      encryption={encryption()}
      providers={OPTIONS}
      request={null}
      archived={false}
      {...props}
    />,
  );
}

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  secrets.confirmPasswordAction.mockReset();
  router.refresh.mockReset();
});

describe('encryption formatting', () => {
  it('writes a policy that allows encrypt and decrypt on the one key, and nothing else', () => {
    const setup = transitSetup('transit', 'envvault');
    expect(setup?.key).toBe('bao write -f transit/keys/envvault type=aes256-gcm96 derived=true');
    expect(setup?.policy).toContain('path "transit/encrypt/envvault"');
    expect(setup?.policy).toContain('path "transit/decrypt/envvault"');
    expect(setup?.policy.match(/capabilities = \["update"\]/g)).toHaveLength(2);
    expect(setup?.policy).not.toMatch(/keys\/|export|rotate|delete|\*/);
  });

  it('gives no command for a name that could carry anything else into it', () => {
    expect(transitSetup('transit', '')).toBeNull();
    expect(transitSetup('transit', 'key; rm')).toBeNull();
    expect(transitSetup('tran/sit', 'key')).toBeNull();
    expect(transitSetup('transit', 'key"\n}')).toBeNull();
  });

  it('sends one sign in method and leaves empty optional fields out', () => {
    const approle = transitSettings({
      ...EMPTY_TRANSIT_FORM,
      address: ' https://vault.example.test ',
      keyName: 'envvault',
      roleId: ROLE_ID,
      secretId: SECRET_ID,
      token: 'left over from switching method',
    });
    expect(approle).toEqual({
      address: 'https://vault.example.test',
      mount: 'transit',
      keyName: 'envvault',
      approleMount: 'approle',
      roleId: ROLE_ID,
      secretId: SECRET_ID,
    });
    const token = transitSettings({ ...EMPTY_TRANSIT_FORM, method: 'token', token: 't' });
    expect(token).not.toHaveProperty('roleId');
    expect(token).not.toHaveProperty('secretId');
  });

  it('names the consequence and the absence of a fallback while the provider is out', () => {
    expect(providerBanner({ status: 'ACTIVE', provider: 'PLATFORM' })).toBeNull();
    const down = providerBanner({ status: 'UNREACHABLE', provider: 'VAULT_TRANSIT' });
    expect(down?.title).toBe('The key provider cannot be reached');
    expect(down?.body).toContain('does not fall back');
    expect(providerBanner({ status: 'DENIED', provider: 'PLATFORM' })?.body).toContain('operator');
  });

  it('labels readable settings and skips empty ones', () => {
    expect(
      settingRows({ address: 'https://v.example.test', namespace: null, hasCaCertificate: true }),
    ).toEqual([
      { name: 'Address', value: 'https://v.example.test' },
      { name: 'CA certificate', value: 'Set' },
    ]);
  });
});

describe('EncryptionPanel', () => {
  it('shows the provider, its health and the key version', () => {
    renderPanel();
    expect(screen.getByTestId('key-provider-name')).toHaveTextContent('EnvVault platform key');
    expect(screen.getByTestId('key-status')).toHaveTextContent('Active');
    expect(screen.getByText('Version 1 of 1 in use')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('raises a banner while the provider refuses, and offers no rotation meanwhile', () => {
    renderPanel({
      encryption: encryption({
        provider: 'VAULT_TRANSIT',
        status: 'DENIED',
        lastErrorCode: 'KEY_ACCESS_DENIED',
        settings: { address: 'https://vault.example.test', auth: 'approle' },
      }),
    });
    const banner = screen.getByRole('alert');
    expect(banner).toHaveTextContent('The key provider refuses EnvVault');
    expect(banner).toHaveTextContent('does not fall back');
    expect(banner).toHaveTextContent('KEY_ACCESS_DENIED');
    expect(screen.getByRole('button', { name: 'Rotate key' })).toBeDisabled();
    expect(screen.getByText('AppRole')).toBeInTheDocument();
  });

  it('explains a deployment without workspace keys and offers nothing to change', () => {
    renderPanel({ encryption: encryption({ mode: 'keyring' }) });
    expect(screen.getByTestId('key-mode-note')).toHaveTextContent('one platform keyring');
    expect(screen.queryByRole('button', { name: 'Rotate key' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Set up' })).not.toBeInTheDocument();
  });

  it('hides every control from a reader', () => {
    renderPanel({ encryption: encryption({ can: { manage: false } }) });
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('reports migration progress', () => {
    renderPanel({
      encryption: encryption({
        envelopesToRewrap: 12,
        previousWrappingExpiresAt: '2026-12-08T10:00:00.000Z',
      }),
    });
    const facts = screen.getByTestId('key-migration-facts');
    expect(facts).toHaveTextContent('12 stored items');
    expect(facts).toHaveTextContent('Dec 8, 2026');
  });

  it('shows a pending change and lets a reviewer approve it after the password', async () => {
    const user = userEvent.setup();
    const pending = request();
    actions.decideKeyChangeAction
      .mockResolvedValueOnce({ ok: false, code: 'STEP_UP_REQUIRED', message: 'Confirm' })
      .mockResolvedValueOnce({ ok: true, data: pending, message: 'Key change approved.' });
    secrets.confirmPasswordAction.mockResolvedValue({ ok: true, data: undefined });
    renderPanel({ request: pending });

    expect(screen.getByTestId('key-change-status')).toHaveTextContent('Pending review');
    expect(screen.getByTestId('key-change-approvals')).toHaveTextContent('0 of 1');
    expect(screen.getByText('https://vault.example.test')).toBeInTheDocument();
    // One change at a time: nothing else can be started while this one is open.
    expect(screen.queryByRole('button', { name: 'Rotate key' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog', { name: 'Confirm your password' });
    await user.type(within(dialog).getByLabelText(/Password/), 'pw-synthetic');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(actions.decideKeyChangeAction).toHaveBeenCalledTimes(2);
    });
    expect(actions.decideKeyChangeAction).toHaveBeenLastCalledWith(W, pending.id, 'approve', {
      revision: 1,
      proposalDigest: pending.proposalDigest,
    });
    await waitFor(() => {
      expect(router.refresh).toHaveBeenCalled();
    });
  });

  it('lets the proposer cancel and tells them someone else decides', () => {
    renderPanel({
      request: request({
        executeAfter: '2026-12-03T10:00:00.000Z',
        viewer: { isRequester: true, hasDecided: false, canReview: false, canCancel: true },
      }),
    });
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel request' })).toBeInTheDocument();
    expect(screen.getByText(/someone else decides it/)).toBeInTheDocument();
    expect(screen.getByText(/nobody else can decide it/)).toBeInTheDocument();
  });

  it('walks through the setup, checks the connection and proposes without keeping the credential', async () => {
    const user = userEvent.setup();
    actions.checkKeyProviderAction.mockResolvedValue({
      ok: true,
      data: { ok: true, reason: null, message: 'The key wrapped and unwrapped a test value.' },
    });
    actions.proposeKeyChangeAction.mockResolvedValue({
      ok: true,
      data: request(),
      message: 'Key change proposed.',
    });
    renderPanel();

    await user.click(screen.getByRole('button', { name: 'Set up' }));
    const dialog = await screen.findByRole('dialog', { name: 'Use your own key' });
    expect(within(dialog).getByRole('button', { name: 'Next' })).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/^Key name/), 'envvault');
    expect(within(dialog).getByLabelText('Policy for EnvVault')).toHaveTextContent(
      'path "transit/encrypt/envvault"',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Next' }));

    await user.type(within(dialog).getByLabelText(/^Address/), 'https://vault.example.test');
    await user.type(within(dialog).getByLabelText(/^Role ID/), ROLE_ID);
    const secretField = within(dialog).getByLabelText(/^Secret ID/);
    expect(secretField).toHaveAttribute('type', 'password');
    await user.type(secretField, SECRET_ID);
    await user.click(within(dialog).getByRole('button', { name: 'Check connection' }));
    expect(await within(dialog).findByText('Works')).toBeInTheDocument();
    expect(actions.checkKeyProviderAction).toHaveBeenCalledWith(
      W,
      expect.objectContaining({ keyName: 'envvault', roleId: ROLE_ID, secretId: SECRET_ID }),
    );

    await user.click(within(dialog).getByRole('button', { name: 'Next' }));
    const propose = within(dialog).getByRole('button', { name: 'Propose change' });
    expect(propose).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/^Reason/), 'Compliance asks for our own key');
    await user.click(propose);
    await waitFor(() => {
      expect(actions.proposeKeyChangeAction).toHaveBeenCalledWith(W, {
        provider: 'VAULT_TRANSIT',
        settings: expect.objectContaining({ secretId: SECRET_ID }) as unknown,
        reason: 'Compliance asks for our own key',
      });
    });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Use your own key' })).not.toBeInTheDocument();
    });
    expect(document.body).not.toHaveTextContent(SECRET_ID);
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);

    // Opening it again starts empty: the credential did not outlive the dialog.
    await user.click(screen.getByRole('button', { name: 'Set up' }));
    const again = await screen.findByRole('dialog', { name: 'Use your own key' });
    expect(within(again).getByLabelText(/^Key name/)).toHaveValue('');
  });

  it('says so when the status cannot be loaded', () => {
    renderPanel({ encryption: null });
    expect(screen.getByRole('alert')).toHaveTextContent('could not be loaded');
  });
});
