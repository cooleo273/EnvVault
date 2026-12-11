'use client';

import type {
  WorkspaceChangeRequest,
  WorkspaceEncryption,
  WorkspaceKeyProviderOptions,
} from '@envvault/shared';
import { AlertTriangleIcon, KeyRound, RefreshCw } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ConfirmDialog } from '@/components/feedback/confirm-dialog';
import { ResponsiveModal } from '@/components/feedback/responsive-modal';
import { ErrorState } from '@/components/feedback/states';
import { StatusBadge } from '@/components/feedback/status-badge';
import { notify } from '@/components/feedback/toast';
import { FormField } from '@/components/forms/form-field';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { CHANGE_REQUEST_STATUS, personName, when } from '@/features/collaboration/format';
import type { SecretActionResult } from '@/features/secrets/action-helpers';
import { StepUpDialog } from '@/features/secrets/step-up-dialog';
import { decideKeyChangeAction, proposeKeyChangeAction, rotateWorkspaceKeyAction } from './actions';
import { KEY_STATUS, PROVIDER_LABELS, providerBanner, settingRows } from './format';
import { KeyChangeDialog } from './key-change-dialog';

const STEP_UP_TEXT = 'Changing the key that protects a workspace needs your password.';
const OPEN_STATUSES = new Set(['PENDING_REVIEW', 'APPROVED', 'EXECUTING']);

function Fact({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <dt className="text-sm text-muted-foreground">{name}</dt>
      <dd className="min-w-0 text-sm break-words sm:text-right">{children}</dd>
    </div>
  );
}

export interface EncryptionPanelProps {
  workspaceId: string;
  /** Null when the status could not be loaded. */
  encryption: WorkspaceEncryption | null;
  providers: WorkspaceKeyProviderOptions['items'];
  /** The open request, or the one the address asked for. */
  request: WorkspaceChangeRequest | null;
  archived: boolean;
}

type Pending = () => Promise<SecretActionResult<unknown>>;

/**
 * Which key protects the workspace, whether it answers, and the one change
 * that can be in flight. Nothing here holds or shows key material or a stored
 * credential: the API never returns either.
 */
export function EncryptionPanel({
  workspaceId,
  encryption,
  providers,
  request,
  archived,
}: EncryptionPanelProps) {
  const router = useRouter();
  const [wizard, setWizard] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [returning, setReturning] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  // The action a password confirmation interrupted, run again once it is given.
  const [interrupted, setInterrupted] = useState<Pending | null>(null);

  if (!encryption) {
    return (
      <div className="rounded-lg border bg-surface">
        <ErrorState
          title="Encryption status could not be loaded"
          description="Nothing has changed. Try again in a moment."
          onRetry={() => {
            router.refresh();
          }}
        />
      </div>
    );
  }

  /** Runs an action, asks for the password when the API wants it, and reports the outcome. */
  async function attempt(action: Pending): Promise<boolean> {
    setBusy(true);
    try {
      const result = await action();
      if (result.ok) {
        if (result.message) notify.success(result.message);
        router.refresh();
        return true;
      }
      if (result.code === 'STEP_UP_REQUIRED') setInterrupted(() => action);
      else notify.error(result.message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  const banner = providerBanner(encryption);
  const workspaceKeys = encryption.mode === 'workspace_keys';
  const openRequest = request && OPEN_STATUSES.has(request.status) ? request : null;
  const canChange = encryption.can.manage && workspaceKeys && !archived && !openRequest;
  const offered = providers.filter((option) => !option.current && option.provider !== 'PLATFORM');
  const status = KEY_STATUS[encryption.status];

  return (
    <div className="flex flex-col gap-6">
      {banner ? (
        <div
          role="alert"
          className="flex items-start gap-3 rounded-lg border border-danger-border bg-danger-subtle px-4 py-3"
        >
          <AlertTriangleIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-danger" />
          <div className="flex min-w-0 flex-col gap-1">
            <p className="text-sm font-semibold text-danger">{banner.title}</p>
            <p className="text-sm">{banner.body}</p>
            {encryption.lastErrorCode ? (
              <p className="text-xs text-muted-foreground">
                Reference: <code className="font-mono">{encryption.lastErrorCode}</code>
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      <section aria-labelledby="key-provider" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="key-provider" className="text-sm font-semibold">
            Key provider
          </h2>
          <StatusBadge tone={status.tone} label={status.label} data-testid="key-status" />
        </div>
        <dl className="divide-y rounded-lg border bg-surface">
          <Fact name="Provider">
            <span data-testid="key-provider-name">{PROVIDER_LABELS[encryption.provider]}</span>
          </Fact>
          {settingRows(encryption.settings).map((row) => (
            <Fact key={row.name} name={row.name}>
              <span className="font-mono text-xs">{row.value}</span>
            </Fact>
          ))}
          {workspaceKeys ? (
            <Fact name="Workspace key version">
              {encryption.activeKeyVersion === null
                ? 'Not created yet'
                : `Version ${String(encryption.activeKeyVersion)} of ${String(encryption.keyVersions)} in use`}
            </Fact>
          ) : null}
          <Fact name="Last checked">{when(encryption.lastCheckedAt)}</Fact>
        </dl>
        {workspaceKeys ? null : (
          <p className="text-sm text-muted-foreground" data-testid="key-mode-note">
            {encryption.mode === 'disabled'
              ? 'Encryption is not configured on this EnvVault, so values cannot be stored.'
              : 'This EnvVault protects every workspace with one platform keyring. Keys per workspace are not turned on, so there is nothing to change here.'}
          </p>
        )}
      </section>

      {workspaceKeys &&
      (encryption.envelopesToRewrap > 0 || encryption.previousWrappingExpiresAt) ? (
        <section aria-labelledby="key-migration" className="flex flex-col gap-3">
          <h2 id="key-migration" className="text-sm font-semibold">
            Migration
          </h2>
          <dl className="divide-y rounded-lg border bg-surface" data-testid="key-migration-facts">
            <Fact name="Still wrapped by an older key version">
              {encryption.envelopesToRewrap === 0
                ? 'Nothing left'
                : `${String(encryption.envelopesToRewrap)} stored ${encryption.envelopesToRewrap === 1 ? 'item' : 'items'}, rewrapped in the background`}
            </Fact>
            {encryption.previousWrappingExpiresAt ? (
              <Fact name="Previous provider's wrapping kept until">
                {when(encryption.previousWrappingExpiresAt)}
              </Fact>
            ) : null}
          </dl>
          <p className="text-sm text-muted-foreground">
            Rewrapping changes how keys are wrapped. Stored values are not decrypted or encrypted
            again.
          </p>
        </section>
      ) : null}

      {request ? (
        <section aria-labelledby="key-change" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="key-change" className="text-sm font-semibold">
              {openRequest ? 'Pending change' : 'Key change'}
            </h2>
            <StatusBadge
              {...CHANGE_REQUEST_STATUS[request.status]}
              data-testid="key-change-status"
            />
          </div>
          <dl className="divide-y rounded-lg border bg-surface">
            <Fact name="Change to">{PROVIDER_LABELS[request.keyChange.provider]}</Fact>
            {settingRows(request.keyChange.settings).map((row) => (
              <Fact key={row.name} name={row.name}>
                <span className="font-mono text-xs">{row.value}</span>
              </Fact>
            ))}
            <Fact name="Proposed by">{personName(request.requestedBy)}</Fact>
            {request.description ? <Fact name="Reason">{request.description}</Fact> : null}
            <Fact name="Approvals">
              <span className="tabular-nums" data-testid="key-change-approvals">
                {request.approvals} of {request.requiredApprovals}
              </span>
            </Fact>
            {request.executeAfter && openRequest ? (
              <Fact name="Runs by itself">
                {when(request.executeAfter)}, because nobody else can decide it. It can be cancelled
                until then.
              </Fact>
            ) : null}
            {request.outcome?.message ? (
              <Fact name="Outcome">{request.outcome.message}</Fact>
            ) : null}
          </dl>
          {openRequest && !archived ? (
            <div className="flex flex-wrap gap-2">
              {request.viewer.canReview && !request.viewer.hasDecided ? (
                <>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      void attempt(() =>
                        decideKeyChangeAction(workspaceId, request.id, 'approve', {
                          revision: request.revision,
                          proposalDigest: request.proposalDigest,
                        }),
                      );
                    }}
                  >
                    Approve
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      void attempt(() =>
                        decideKeyChangeAction(workspaceId, request.id, 'reject', {
                          revision: request.revision,
                          proposalDigest: request.proposalDigest,
                        }),
                      );
                    }}
                  >
                    Reject
                  </Button>
                </>
              ) : null}
              {request.viewer.canCancel ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    void attempt(() => decideKeyChangeAction(workspaceId, request.id, 'cancel'));
                  }}
                >
                  Cancel request
                </Button>
              ) : null}
              {request.viewer.isRequester && !request.viewer.canReview ? (
                <p className="w-full text-sm text-muted-foreground">
                  You proposed this change, so someone else decides it.
                </p>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {canChange ? (
        <section aria-labelledby="key-actions" className="flex flex-col gap-3">
          <h2 id="key-actions" className="text-sm font-semibold">
            Change
          </h2>
          <ul className="divide-y rounded-lg border bg-surface">
            <li className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 flex-col">
                <span className="text-sm font-medium">Rotate the workspace key</span>
                <span className="text-sm text-muted-foreground">
                  A new version under the same provider. Older data keys are rewrapped in the
                  background.
                </span>
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || encryption.status !== 'ACTIVE'}
                onClick={() => {
                  setRotating(true);
                }}
              >
                <RefreshCw aria-hidden="true" />
                Rotate key
              </Button>
            </li>
            {offered.map((option) => (
              <li
                key={option.provider}
                className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex min-w-0 flex-col">
                  <span className="text-sm font-medium">{option.name}</span>
                  <span className="text-sm text-muted-foreground">
                    {option.available
                      ? option.description
                      : (option.unavailableReason ?? 'Not available on this EnvVault.')}
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || !option.available}
                  onClick={() => {
                    setWizard(true);
                  }}
                >
                  <KeyRound aria-hidden="true" />
                  Set up
                </Button>
              </li>
            ))}
            {encryption.provider === 'PLATFORM' ? null : (
              <li className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex min-w-0 flex-col">
                  <span className="text-sm font-medium">Return to the platform key</span>
                  <span className="text-sm text-muted-foreground">
                    Your server must be reachable for the move. The stored credential is deleted
                    afterwards.
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setReturning(true);
                  }}
                >
                  Propose
                </Button>
              </li>
            )}
          </ul>
        </section>
      ) : null}

      <KeyChangeDialog workspaceId={workspaceId} open={wizard} onOpenChange={setWizard} />

      <ConfirmDialog
        open={rotating}
        onOpenChange={setRotating}
        title="Rotate the workspace key?"
        description="New data is protected by a new key version at once. Existing data keys are rewrapped in the background; stored values are not encrypted again."
        confirmLabel="Rotate key"
        onConfirm={async () => {
          await attempt(() => rotateWorkspaceKeyAction(workspaceId));
          setRotating(false);
        }}
      />

      <ResponsiveModal
        open={returning}
        onOpenChange={(next) => {
          if (busy) return;
          if (!next) setReason('');
          setReturning(next);
        }}
        title="Return to the platform key"
        description="This is a key change like any other: someone else approves it, or it waits out a delay."
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            const text = reason;
            void attempt(() =>
              proposeKeyChangeAction(workspaceId, {
                provider: 'PLATFORM',
                settings: {},
                reason: text,
              }),
            ).then((done) => {
              if (done) {
                setReason('');
                setReturning(false);
              }
            });
          }}
        >
          <FormField
            label="Reason"
            description="Shown to whoever reviews the change and kept in the audit log."
            required
          >
            {(control) => (
              <Textarea
                {...control}
                rows={3}
                maxLength={500}
                value={reason}
                onChange={(event) => {
                  setReason(event.target.value);
                }}
              />
            )}
          </FormField>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setReason('');
                setReturning(false);
              }}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={busy || reason.trim() === ''} aria-busy={busy}>
              Propose change
            </Button>
          </div>
        </form>
      </ResponsiveModal>

      <StepUpDialog
        open={interrupted !== null}
        onOpenChange={(next) => {
          if (!next) setInterrupted(null);
        }}
        description={STEP_UP_TEXT}
        onConfirmed={() => {
          const resume = interrupted;
          setInterrupted(null);
          if (resume) {
            void attempt(resume).then((done) => {
              if (done) {
                setReason('');
                setReturning(false);
              }
            });
          }
        }}
      />
    </div>
  );
}
