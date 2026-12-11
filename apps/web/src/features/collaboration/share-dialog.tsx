'use client';

import {
  COLLABORATION_LIMITS,
  type CreatedSecretShare,
  type ShareRecipientOptions,
} from '@envvault/shared';
import { TriangleAlert } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { ResponsiveModal } from '@/components/feedback/responsive-modal';
import { CopyField } from '@/components/forms/copy-field';
import { FormField } from '@/components/forms/form-field';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SwitchField } from '@/components/ui/switch';
import { NativeSelect } from '@/components/ui/textarea';
import { useStepUp } from '@/features/machines/shared';
import { createShareAction, shareRecipientsAction } from './actions';
import { formatDuration, personName, shareExpiryOptions, shareMaxRetrievals, when } from './format';

type Mode = 'RECIPIENT' | 'LINK';

/**
 * Shares the current value of one variable. A link is shown exactly once,
 * from this component's state: it is never logged, stored in the browser or
 * placed in a query string, and it is gone when the dialog closes.
 */
export function ShareDialog({
  workspaceId,
  projectId,
  environmentId,
  secret,
  open,
  onOpenChange,
}: {
  workspaceId: string;
  projectId: string;
  environmentId: string;
  secret: { id: string; key: string };
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const formId = useId();
  const confirmId = useId();
  const { run, dialog: stepUpDialog } = useStepUp(
    'Sharing this value is a sensitive action. Confirm your password to continue.',
  );
  const [mode, setMode] = useState<Mode>('RECIPIENT');
  const [recipients, setRecipients] = useState<ShareRecipientOptions['items'] | null>(null);
  const [recipient, setRecipient] = useState('');
  const [expiresInMinutes, setExpiresInMinutes] = useState(60);
  const [maxRetrievals, setMaxRetrievals] = useState(1);
  const [note, setNote] = useState('');
  const [requireAuthentication, setRequireAuthentication] = useState(true);
  const [confirmAnonymous, setConfirmAnonymous] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [created, setCreated] = useState<CreatedSecretShare | null>(null);

  useEffect(() => {
    let cancelled = false;
    void shareRecipientsAction(workspaceId, projectId, environmentId).then((result) => {
      if (!cancelled) setRecipients(result.ok ? result.data.items : []);
    });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, projectId, environmentId]);

  const anonymous = mode === 'LINK' && !requireAuthentication;
  const expiryOptions = shareExpiryOptions(anonymous);
  const retrievalLimit = shareMaxRetrievals(anonymous);
  const expiry = expiryOptions.some((o) => o.minutes === expiresInMinutes)
    ? expiresInMinutes
    : (expiryOptions.at(-1)?.minutes ?? COLLABORATION_LIMITS.shareMinMinutes);
  const retrievals = Math.min(maxRetrievals, retrievalLimit);

  function close(next: boolean) {
    if (pending) return;
    if (!next) setCreated(null);
    onOpenChange(next);
  }

  async function submit(event: React.SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mode === 'RECIPIENT' && !recipient) {
      setErrors({ recipientMembershipId: 'Choose who receives this value' });
      return;
    }
    if (anonymous && !confirmAnonymous) {
      setErrors({ confirmAnonymous: 'Confirm that anyone holding the link can read the value.' });
      return;
    }
    setErrors({});
    const input = {
      mode,
      expiresInMinutes: expiry,
      maxRetrievals: retrievals,
      ...(note.trim() ? { note } : {}),
      ...(mode === 'RECIPIENT'
        ? { recipientMembershipId: recipient }
        : { requireAuthentication, confirmAnonymous: anonymous && confirmAnonymous }),
    };
    setPending(true);
    try {
      await run(
        async () => {
          const result = await createShareAction(
            workspaceId,
            projectId,
            environmentId,
            secret.id,
            input,
          );
          if (!result.ok && result.fieldErrors) setErrors(result.fieldErrors);
          return result;
        },
        (share) => {
          setCreated(share);
        },
      );
    } finally {
      setPending(false);
    }
  }

  if (created) {
    const isLink = created.mode === 'LINK';
    return (
      <ResponsiveModal
        open={open}
        onOpenChange={close}
        title={isLink ? 'Share link created' : 'Value shared'}
        footer={
          <Button
            onClick={() => {
              close(false);
            }}
          >
            Done
          </Button>
        }
      >
        <div className="flex flex-col gap-4" data-testid="share-created">
          {isLink ? (
            <>
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border border-warning-border bg-warning-subtle p-3 text-sm"
              >
                <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
                <p>
                  Copy this link now. It cannot be shown again: EnvVault keeps only a digest of it.
                  {created.requireAuthentication
                    ? ' Only a signed in member of this workspace can open it.'
                    : ' Anyone who has the link can read the value, so send it over a private channel.'}
                </p>
              </div>
              <CopyField label="Share link" value={`${window.location.origin}${created.path}`} />
            </>
          ) : (
            <p role="status" className="text-sm">
              {personName(created.recipient)} can now open {created.secret.key} from{' '}
              <strong className="font-medium">Shared with me</strong>. They were notified.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            Opens at most {created.maxRetrievals} {created.maxRetrievals === 1 ? 'time' : 'times'}.
            Expires {when(created.expiresAt)}. You can revoke it from the Shares tab of this
            environment.
          </p>
        </div>
      </ResponsiveModal>
    );
  }

  return (
    <>
      <ResponsiveModal
        open={open}
        onOpenChange={close}
        title={`Share ${secret.key}`}
        description="Shares the current value for a limited time. The recipient gets this one value and no other access."
        className="sm:max-w-xl"
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => {
                close(false);
              }}
            >
              Cancel
            </Button>
            <Button type="submit" form={formId} disabled={pending} aria-busy={pending}>
              {pending ? 'Sharing…' : mode === 'LINK' ? 'Create link' : 'Share'}
            </Button>
          </>
        }
      >
        <form
          id={formId}
          className="flex flex-col gap-4"
          noValidate
          onSubmit={(e) => void submit(e)}
        >
          <fieldset className="flex flex-col gap-1.5">
            <legend className="text-sm leading-none font-medium">Share with</legend>
            <div className="mt-1.5 flex flex-col gap-1.5 sm:flex-row sm:gap-4">
              {(
                [
                  ['RECIPIENT', 'Named recipient'],
                  ['LINK', 'Link'],
                ] as const
              ).map(([value, label]) => (
                <label key={value} className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name={`${formId}-mode`}
                    checked={mode === value}
                    onChange={() => {
                      setMode(value);
                      setErrors({});
                    }}
                  />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>

          {mode === 'RECIPIENT' ? (
            <FormField
              label="Recipient"
              required
              error={errors.recipientMembershipId}
              description="A member of this workspace. They sign in and open the value from Shared with me."
            >
              {(control) => (
                <NativeSelect
                  {...control}
                  value={recipient}
                  disabled={recipients === null}
                  onChange={(e) => {
                    setRecipient(e.target.value);
                  }}
                >
                  <option value="" disabled>
                    {recipients === null ? 'Loading…' : 'Choose…'}
                  </option>
                  {(recipients ?? []).map((r) => (
                    <option key={r.workspaceMembershipId} value={r.workspaceMembershipId}>
                      {r.user.displayName
                        ? `${r.user.displayName} (${r.user.email})`
                        : r.user.email}
                    </option>
                  ))}
                </NativeSelect>
              )}
            </FormField>
          ) : (
            <>
              <SwitchField
                checked={requireAuthentication}
                onCheckedChange={(checked) => {
                  setRequireAuthentication(checked);
                  setConfirmAnonymous(false);
                  setErrors({});
                }}
                label="Requires sign in"
                description="Only a signed in member of this workspace can open the link."
              />
              {anonymous ? (
                <div
                  role="group"
                  aria-label="Anonymous link warning"
                  className="flex flex-col gap-2 rounded-md border border-danger-border bg-danger-subtle p-3 text-sm"
                >
                  <p className="flex items-center gap-2 font-medium text-danger">
                    <TriangleAlert aria-hidden="true" className="size-4" />
                    Anyone who has this link can read the value
                  </p>
                  <p>
                    No account is needed to open it. If it is forwarded, pasted in a chat or caught
                    by a mail scanner, whoever holds it gets the secret. It lasts at most{' '}
                    {formatDuration(COLLABORATION_LIMITS.linkShareMaxMinutes)} and opens at most{' '}
                    {COLLABORATION_LIMITS.linkShareMaxRetrievals} times.
                  </p>
                  <label htmlFor={confirmId} className="flex items-start gap-2">
                    <input
                      id={confirmId}
                      type="checkbox"
                      className="mt-0.5 size-4"
                      checked={confirmAnonymous}
                      aria-invalid={errors.confirmAnonymous ? true : undefined}
                      onChange={(e) => {
                        setConfirmAnonymous(e.target.checked);
                      }}
                    />
                    I understand that this link works without signing in
                  </label>
                  {errors.confirmAnonymous ? (
                    <p role="alert" className="text-sm text-danger">
                      {errors.confirmAnonymous}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <FormField label="Expires after" required error={errors.expiresInMinutes}>
              {(control) => (
                <NativeSelect
                  {...control}
                  value={expiry}
                  onChange={(e) => {
                    setExpiresInMinutes(Number(e.target.value));
                  }}
                >
                  {expiryOptions.map((option) => (
                    <option key={option.minutes} value={option.minutes}>
                      {option.label}
                    </option>
                  ))}
                </NativeSelect>
              )}
            </FormField>
            <FormField
              label="Maximum retrievals"
              required
              error={errors.maxRetrievals}
              description={`Between 1 and ${String(retrievalLimit)}.`}
            >
              {(control) => (
                <Input
                  {...control}
                  type="number"
                  min={1}
                  max={retrievalLimit}
                  value={retrievals}
                  onChange={(e) => {
                    setMaxRetrievals(Math.max(1, Math.floor(Number(e.target.value)) || 1));
                  }}
                />
              )}
            </FormField>
          </div>

          <FormField
            label="Note"
            error={errors.note}
            description="Optional, shown to the recipient. Never put the value itself here."
          >
            {(control) => (
              <Input
                {...control}
                value={note}
                maxLength={500}
                autoComplete="off"
                onChange={(e) => {
                  setNote(e.target.value);
                }}
              />
            )}
          </FormField>
        </form>
      </ResponsiveModal>
      {stepUpDialog}
    </>
  );
}
