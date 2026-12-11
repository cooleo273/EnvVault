'use client';

import type { RotationDetail } from '@envvault/shared';
import { Check, Circle, CircleDot, X } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useState } from 'react';
import { ConfirmDialog } from '@/components/feedback/confirm-dialog';
import { ResponsiveModal } from '@/components/feedback/responsive-modal';
import { StatusBadge } from '@/components/feedback/status-badge';
import { notify } from '@/components/feedback/toast';
import { FormField } from '@/components/forms/form-field';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { STATUS_TONE_CLASSES } from '@/design/tokens';
import { changeRequestHref, personName, when } from '@/features/collaboration/format';
import { useStepUp } from '@/features/machines/shared';
import { reportAction } from '@/lib/action-result';
import { cn } from '@/lib/utils';
import { cancelRotationAction, retryRotationAction } from './actions';
import {
  credentialHref,
  isRotationMoving,
  partialSummary,
  ROTATION_STATUS,
  ROTATION_STEP_LABELS,
  rotationHref,
  STEP_STATE,
  type StepState,
  stepTimeline,
  targetResultLabel,
  TRIGGER_LABELS,
  VALIDATION_STATUS,
} from './format';
import { ProtectedMark, Section } from './parts';

const REFRESH_MS = 5_000;

const STEP_ICONS: Record<StepState, typeof Check> = {
  done: Check,
  current: CircleDot,
  failed: X,
  pending: Circle,
};

const ATTEMPT_STATUS = {
  RUNNING: { label: 'Running', tone: 'info' },
  SUCCEEDED: { label: 'Succeeded', tone: 'success' },
  FAILED: { label: 'Failed', tone: 'danger' },
  ABANDONED: { label: 'Abandoned', tone: 'neutral' },
} as const;

/** What the status means for this rotation, in one sentence. */
function statusNote(rotation: RotationDetail): string {
  switch (rotation.status) {
    case 'AWAITING_APPROVAL':
      return 'Waiting for a reviewer to approve the change request. Nothing has changed yet.';
    case 'QUEUED':
      return 'Waiting for a worker to pick it up.';
    case 'RUNNING':
      return 'The rotation is running.';
    case 'RETRY_SCHEDULED':
      return 'A step failed in a way that may pass. It is tried again shortly.';
    case 'WAITING':
      return rotation.waitingFor === 'GRACE_PERIOD'
        ? 'The new value is in place. The previous credential is revoked when the grace period ends.'
        : 'The new value is stored. Waiting for the deployment targets to be synchronised.';
    case 'SUCCEEDED':
      return 'The rotation finished.';
    case 'PARTIAL':
      return 'The new value is stored, but a later step did not finish.';
    case 'FAILED':
      return 'The rotation stopped. The stored value was not replaced unless a new version is listed below.';
    case 'CANCELLED':
      return 'The rotation was cancelled before the replacement was stored.';
    case 'NEEDS_ATTENTION':
      return 'EnvVault does not know what the provider did. A person has to check before anything is repeated.';
  }
}

function Flag({ label, confirmed }: { label: string; confirmed: boolean }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd>
        <StatusBadge
          tone={confirmed ? 'success' : 'neutral'}
          label={confirmed ? 'Confirmed' : 'Not confirmed'}
          dot={false}
        />
      </dd>
    </>
  );
}

function RetryDialog({
  workspaceId,
  rotation,
  onOpenChange,
}: {
  workspaceId: string;
  rotation: RotationDetail;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const formId = useId();
  const checkbox = useId();
  const [acknowledged, setAcknowledged] = useState(false);
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [pending, setPending] = useState(false);
  const { run, dialog: stepUpDialog } = useStepUp(
    'Rotating a credential in a protected environment is a sensitive action. Confirm your password to continue.',
  );
  const uncertain = rotation.status === 'NEEDS_ATTENTION';
  // A partial rotation continues with the value it already stored; anything else starts over.
  const needsValue = rotation.mode === 'MANUAL' && rotation.status !== 'PARTIAL';
  const blocked = (uncertain && !acknowledged) || (needsValue && value === '');

  function close(next: boolean) {
    if (pending) return;
    if (!next) setValue('');
    onOpenChange(next);
  }

  async function submit(event: React.SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked) return;
    setPending(true);
    setError(undefined);
    try {
      await run(
        async () => {
          const result = await retryRotationAction(
            workspaceId,
            rotation.project.id,
            rotation.environment.id,
            rotation.id,
            {
              acknowledgeExternalState: uncertain && acknowledged,
              ...(needsValue ? { value } : {}),
            },
          );
          if (!result.ok && result.code !== 'STEP_UP_REQUIRED') setError(result.message);
          return result;
        },
        (next, message) => {
          setValue('');
          notify.success(message ?? 'Retry started.');
          onOpenChange(false);
          if (next.id === rotation.id) router.refresh();
          else {
            router.push(
              rotationHref(workspaceId, rotation.project.id, rotation.environment.id, next.id),
            );
          }
        },
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <ResponsiveModal
        open
        onOpenChange={close}
        title="Retry this rotation"
        description={
          rotation.status === 'PARTIAL'
            ? 'Continues with the steps that did not finish. The stored value is not replaced again.'
            : 'Starts a new rotation of this credential with the same settings.'
        }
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
            <Button type="submit" form={formId} disabled={pending || blocked} aria-busy={pending}>
              {pending ? 'Starting…' : 'Retry'}
            </Button>
          </>
        }
      >
        <form
          id={formId}
          className="flex flex-col gap-4"
          noValidate
          autoComplete="off"
          onSubmit={(e) => void submit(e)}
        >
          {error ? (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          ) : null}
          {uncertain ? (
            <label htmlFor={checkbox} className="flex items-start gap-2 text-sm">
              <input
                id={checkbox}
                type="checkbox"
                className="mt-0.5 size-4"
                checked={acknowledged}
                onChange={(e) => {
                  setAcknowledged(e.target.checked);
                }}
              />
              I checked the provider and know which credentials exist there
            </label>
          ) : null}
          {needsValue ? (
            <FormField
              label="Replacement value"
              required
              description="Sent once and encrypted on arrival. It is never shown again."
            >
              {(control) => (
                <Input
                  {...control}
                  type="password"
                  autoComplete="new-password"
                  spellCheck={false}
                  value={value}
                  onChange={(e) => {
                    setValue(e.target.value);
                  }}
                />
              )}
            </FormField>
          ) : null}
          {!uncertain && !needsValue ? (
            <p className="text-sm text-muted-foreground">Nothing else is needed to retry.</p>
          ) : null}
        </form>
      </ResponsiveModal>
      {stepUpDialog}
    </>
  );
}

/**
 * One rotation: where it stands, what the provider confirmed and what each
 * attempt did. Shows version numbers and states only, never a value.
 */
export function RotationDetails({
  workspaceId,
  rotation,
}: {
  workspaceId: string;
  rotation: RotationDetail;
}) {
  const router = useRouter();
  const [dialog, setDialog] = useState<'cancel' | 'retry' | null>(null);
  const projectId = rotation.project.id;
  const environmentId = rotation.environment.id;
  const status = ROTATION_STATUS[rotation.status];
  const moving = isRotationMoving(rotation.status);
  const partial = rotation.status === 'PARTIAL' ? partialSummary(rotation) : null;

  useEffect(() => {
    if (!moving) return;
    const timer = setInterval(() => {
      router.refresh();
    }, REFRESH_MS);
    return () => {
      clearInterval(timer);
    };
  }, [moving, router]);

  return (
    <div className="flex flex-col gap-5">
      <nav aria-label="Back" className="flex flex-wrap gap-x-4 text-sm">
        <Link
          href={credentialHref(workspaceId, projectId, environmentId, rotation.secret.id)}
          className="focus-ring rounded-sm text-muted-foreground hover:text-foreground"
        >
          Lifecycle of {rotation.secret.key}
        </Link>
      </nav>

      <div className="flex flex-col gap-3 border-b pb-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold">
              Rotation of <span className="font-mono break-all">{rotation.secret.key}</span>
            </h3>
            <StatusBadge tone={status.tone} label={status.label} data-testid="rotation-status" />
          </div>
          <p className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
            {rotation.project.name}, {rotation.environment.name}
            {rotation.environment.isProtected ? <ProtectedMark /> : null}
          </p>
          <p className="text-sm text-muted-foreground" role="status">
            {statusNote(rotation)}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {rotation.can.retry ? (
            <Button
              onClick={() => {
                setDialog('retry');
              }}
            >
              Retry
            </Button>
          ) : null}
          {rotation.can.cancel ? (
            <Button
              variant="outline"
              onClick={() => {
                setDialog('cancel');
              }}
            >
              Cancel rotation
            </Button>
          ) : null}
        </div>
      </div>

      {rotation.status === 'NEEDS_ATTENTION' ? (
        <div
          role="alert"
          className="flex flex-col gap-2 rounded-md border border-danger-border bg-danger-subtle px-3 py-2 text-sm"
        >
          <p className="font-medium text-danger">Check the provider before doing anything else</p>
          <p>
            The step
            {rotation.external.uncertainStep
              ? ` "${ROTATION_STEP_LABELS[rotation.external.uncertainStep]}" `
              : ' that was running '}
            ended without an answer, so the provider may or may not have acted. Look at the
            provider&apos;s own console: see which credentials exist for this secret and remove any
            replacement that should not be there. Retrying asks you to confirm that you looked.
          </p>
        </div>
      ) : null}

      {partial ? (
        <div
          role="status"
          className="grid gap-3 rounded-md border border-warning-border bg-warning-subtle px-3 py-2 text-sm sm:grid-cols-2"
          data-testid="partial-summary"
        >
          <div>
            <p className="font-medium">Done</p>
            <ul className="list-disc pl-5">
              {partial.done.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
          <div>
            <p className="font-medium">Not done</p>
            {partial.notDone.length === 0 ? (
              <p>Nothing else is reported as open. See the error below.</p>
            ) : (
              <ul className="list-disc pl-5">
                {partial.notDone.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}

      <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-2 text-sm sm:grid-cols-[9rem_1fr_9rem_1fr]">
        <dt className="text-muted-foreground">Trigger</dt>
        <dd>{TRIGGER_LABELS[rotation.trigger]}</dd>
        <dt className="text-muted-foreground">Requested by</dt>
        <dd>{rotation.requestedBy ? personName(rotation.requestedBy) : 'EnvVault'}</dd>
        <dt className="text-muted-foreground">Mode</dt>
        <dd>
          {rotation.mode === 'MANUAL' ? 'Manual' : `Managed (${rotation.provider ?? 'provider'})`}
        </dd>
        <dt className="text-muted-foreground">Requested</dt>
        <dd>{when(rotation.createdAt)}</dd>
        <dt className="text-muted-foreground">Started</dt>
        <dd>{rotation.startedAt ? when(rotation.startedAt) : 'Not started'}</dd>
        <dt className="text-muted-foreground">Finished</dt>
        <dd>{rotation.finishedAt ? when(rotation.finishedAt) : 'Not finished'}</dd>
        <dt className="text-muted-foreground">Previous version</dt>
        <dd data-testid="previous-version">{rotation.previousVersion ?? 'None'}</dd>
        <dt className="text-muted-foreground">New version</dt>
        <dd data-testid="new-version">{rotation.newVersion ?? 'Not stored'}</dd>
        <dt className="text-muted-foreground">Validation</dt>
        <dd data-testid="rotation-validation">
          {rotation.validation ? (
            <StatusBadge
              tone={VALIDATION_STATUS[rotation.validation].tone}
              label={VALIDATION_STATUS[rotation.validation].label}
            />
          ) : (
            'Not validated'
          )}
        </dd>
        <dt className="text-muted-foreground">Attempt</dt>
        <dd>
          {rotation.attempt} of {rotation.maxAttempts}
        </dd>
        {rotation.reason ? (
          <>
            <dt className="text-muted-foreground">Reason</dt>
            <dd className="break-words whitespace-pre-wrap sm:col-span-3">{rotation.reason}</dd>
          </>
        ) : null}
        {rotation.changeRequestId ? (
          <>
            <dt className="text-muted-foreground">Approval</dt>
            <dd className="sm:col-span-3">
              <Link
                href={changeRequestHref(workspaceId, projectId, rotation.changeRequestId)}
                className="focus-ring rounded-sm font-medium underline"
              >
                View the change request
              </Link>
            </dd>
          </>
        ) : null}
        {rotation.retryOfId ? (
          <>
            <dt className="text-muted-foreground">Retry of</dt>
            <dd className="sm:col-span-3">
              <Link
                href={rotationHref(workspaceId, projectId, environmentId, rotation.retryOfId)}
                className="focus-ring rounded-sm font-medium underline"
              >
                The earlier rotation
              </Link>
            </dd>
          </>
        ) : null}
      </dl>

      {rotation.errorCode ? (
        <Section title="Error" level={4}>
          <dl
            className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-2 text-sm"
            data-testid="rotation-error"
          >
            <dt className="text-muted-foreground">Code</dt>
            <dd className="font-mono text-xs">{rotation.errorCode}</dd>
            {rotation.errorMessage ? (
              <>
                <dt className="text-muted-foreground">Message</dt>
                <dd className="break-words">{rotation.errorMessage}</dd>
              </>
            ) : null}
          </dl>
        </Section>
      ) : null}

      <Section title="Steps" level={4}>
        <ol className="flex flex-col gap-2" aria-label="Rotation steps">
          {stepTimeline(rotation).map((item, index) => {
            const Icon = STEP_ICONS[item.state];
            const state = STEP_STATE[item.state];
            return (
              <li
                key={item.step}
                className="flex items-center gap-3 text-sm"
                data-testid="rotation-step"
                data-state={item.state}
                aria-current={item.state === 'current' ? 'step' : undefined}
              >
                <span
                  className={cn(
                    'grid size-6 shrink-0 place-items-center rounded-full border',
                    STATUS_TONE_CLASSES[state.tone].badge,
                  )}
                >
                  <Icon aria-hidden="true" className="size-3.5" />
                </span>
                <span className={cn('flex-1', item.state === 'pending' && 'text-muted-foreground')}>
                  {index + 1}. {item.label}
                </span>
                <span className="text-xs text-muted-foreground">{state.label}</span>
              </li>
            );
          })}
        </ol>
      </Section>

      {rotation.mode === 'MANAGED' ? (
        <Section title="Confirmed by the provider" level={4}>
          <dl
            className="grid grid-cols-[14rem_1fr] gap-x-3 gap-y-2 text-sm"
            data-testid="external-state"
          >
            <Flag label="Replacement created" confirmed={rotation.external.created} />
            <Flag label="Replacement activated" confirmed={rotation.external.activated} />
            <Flag
              label="Previous credential revoked"
              confirmed={rotation.external.previousRevoked}
            />
            {rotation.external.replacementRevoked ? (
              <Flag label="Replacement revoked again" confirmed />
            ) : null}
            {rotation.external.uncertainStep ? (
              <>
                <dt className="text-muted-foreground">Outcome unknown at</dt>
                <dd>{ROTATION_STEP_LABELS[rotation.external.uncertainStep]}</dd>
              </>
            ) : null}
          </dl>
        </Section>
      ) : null}

      <Section title="Deployment targets" level={4}>
        {rotation.targets.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No deployment targets are synchronised by this rotation.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <caption className="sr-only">Deployment targets</caption>
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    Target
                  </th>
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    Result
                  </th>
                  <th scope="col" className="py-1.5 font-medium">
                    Error code
                  </th>
                </tr>
              </thead>
              <tbody>
                {rotation.targets.map((target) => {
                  const result = targetResultLabel(target);
                  return (
                    <tr key={target.mappingId} className="border-b last:border-b-0">
                      <th scope="row" className="py-1.5 pr-3 text-left font-normal break-all">
                        {target.target}
                      </th>
                      <td className="py-1.5 pr-3">
                        <StatusBadge tone={result.tone} label={result.label} />
                        {target.status === 'SYNCED' && target.adoption === 'NOT_VERIFIABLE' ? (
                          <span className="block text-xs text-muted-foreground">
                            Whether running applications use the new value cannot be verified from
                            here.
                          </span>
                        ) : null}
                      </td>
                      <td className="py-1.5 font-mono text-sm">{target.errorCode ?? ''}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section title="Attempts" level={4}>
        {rotation.attempts.length === 0 ? (
          <p className="text-sm text-muted-foreground">No attempt has started yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <caption className="sr-only">Attempts</caption>
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    Attempt
                  </th>
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    Status
                  </th>
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    Ended at step
                  </th>
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    Error code
                  </th>
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    Started
                  </th>
                  <th scope="col" className="py-1.5 font-medium">
                    Finished
                  </th>
                </tr>
              </thead>
              <tbody>
                {rotation.attempts.map((attempt) => (
                  <tr key={attempt.number} className="border-b last:border-b-0">
                    <th scope="row" className="py-1.5 pr-3 text-left font-normal tabular-nums">
                      {attempt.number}
                    </th>
                    <td className="py-1.5 pr-3">
                      <StatusBadge
                        tone={ATTEMPT_STATUS[attempt.status].tone}
                        label={ATTEMPT_STATUS[attempt.status].label}
                      />
                    </td>
                    <td className="py-1.5 pr-3 text-sm">{ROTATION_STEP_LABELS[attempt.step]}</td>
                    <td className="py-1.5 pr-3 font-mono text-sm">{attempt.errorCode ?? ''}</td>
                    <td className="py-1.5 pr-3 text-sm whitespace-nowrap">
                      {when(attempt.startedAt)}
                    </td>
                    <td className="py-1.5 text-sm whitespace-nowrap">
                      {attempt.finishedAt ? when(attempt.finishedAt) : 'Running'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <ConfirmDialog
        open={dialog === 'cancel'}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
        title="Cancel this rotation?"
        description="The rotation stops before the replacement is stored. The current value stays in place."
        confirmLabel="Cancel rotation"
        cancelLabel="Keep rotation"
        destructive
        onConfirm={async () => {
          await reportAction(
            cancelRotationAction(workspaceId, projectId, environmentId, rotation.id),
          );
          router.refresh();
        }}
      />
      {dialog === 'retry' ? (
        <RetryDialog
          workspaceId={workspaceId}
          rotation={rotation}
          onOpenChange={(open) => {
            if (!open) setDialog(null);
          }}
        />
      ) : null}
    </div>
  );
}
