'use client';

import type { LifecycleEntry, RequestRotationInput, RotationPreview } from '@envvault/shared';
import { AlertTriangle } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useState } from 'react';
import { ResponsiveModal } from '@/components/feedback/responsive-modal';
import { LoadingSkeleton } from '@/components/feedback/states';
import { StatusBadge } from '@/components/feedback/status-badge';
import { notify } from '@/components/feedback/toast';
import { FormField } from '@/components/forms/form-field';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { reviewerOptionsAction } from '@/features/collaboration/actions';
import { type PersonOption, ReviewerPicker } from '@/features/collaboration/reviewer-picker';
import { useStepUp } from '@/features/machines/shared';
import { previewRotationAction, requestRotationAction } from './actions';
import { dateInputToIso, rotationHref } from './format';

/**
 * Starts a rotation. The preview from the API decides what is asked: a
 * replacement value only for a manual credential, a downtime confirmation
 * where old and new cannot overlap, and which targets are synchronised.
 *
 * The replacement lives in this component's state only while the dialog is
 * open. It is sent once, never rendered back, and dropped on success or close.
 */
export function RotateDialog({
  workspaceId,
  entry,
  onOpenChange,
}: {
  workspaceId: string;
  entry: LifecycleEntry;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const formId = useId();
  const downtimeId = useId();
  const projectId = entry.project.id;
  const environmentId = entry.environment.id;
  const secretId = entry.secret.id;
  const [preview, setPreview] = useState<RotationPreview | null>(null);
  const [loadError, setLoadError] = useState<string | undefined>();
  const [value, setValue] = useState('');
  const [valueExpires, setValueExpires] = useState('');
  const [reason, setReason] = useState('');
  const [acceptDowntime, setAcceptDowntime] = useState(false);
  const [targets, setTargets] = useState<string[]>([]);
  const [reviewers, setReviewers] = useState<string[]>([]);
  const [reviewerOptions, setReviewerOptions] = useState<PersonOption[] | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | undefined>();
  const [pending, setPending] = useState(false);
  const { run, dialog: stepUpDialog } = useStepUp(
    'Rotating a credential in a protected environment is a sensitive action. Confirm your password to continue.',
  );

  useEffect(() => {
    let cancelled = false;
    void previewRotationAction(workspaceId, projectId, environmentId, secretId).then((result) => {
      if (cancelled) return;
      if (!result.ok) {
        setLoadError(result.message);
        return;
      }
      setPreview(result.data);
      setTargets(result.data.targets.map((t) => t.mappingId));
      if (!result.data.requiresApproval) return;
      void reviewerOptionsAction(workspaceId, projectId, environmentId, 'SECRET_ROTATION').then(
        (options) => {
          if (!cancelled) setReviewerOptions(options.ok ? options.data.items : []);
        },
      );
    });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, projectId, environmentId, secretId]);

  function close(next: boolean) {
    if (pending) return;
    if (!next) setValue('');
    onOpenChange(next);
  }

  const manual = preview?.mode === 'MANUAL';
  const unauthorized =
    preview?.targets.filter((t) => !t.authorized && targets.includes(t.mappingId)) ?? [];
  const blocked =
    preview === null ||
    (manual && value === '') ||
    (!preview.overlapSupported && !acceptDowntime) ||
    unauthorized.length > 0;

  async function submit(event: React.SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!preview || blocked) return;
    const expiresAt = valueExpires === '' ? undefined : dateInputToIso(valueExpires);
    if (expiresAt === null) {
      setErrors({ expiresAt: 'Choose a valid date.' });
      return;
    }
    const input: RequestRotationInput = {
      ...(reason.trim() ? { reason: reason.trim() } : {}),
      ...(manual ? { value } : {}),
      ...(manual && expiresAt ? { expiresAt } : {}),
      ...(preview.targets.length > 0 ? { syncMappingIds: targets } : {}),
      ...(preview.requiresApproval ? { reviewerIds: reviewers } : {}),
      acceptDowntime,
    };
    setPending(true);
    setErrors({});
    setFormError(undefined);
    try {
      const action = async () => {
        const result = await requestRotationAction(
          workspaceId,
          projectId,
          environmentId,
          secretId,
          input,
        );
        if (!result.ok && result.code !== 'STEP_UP_REQUIRED') {
          // Repeated in the form so the field it belongs to is marked.
          setErrors(result.fieldErrors ?? {});
          setFormError(result.message);
        }
        return result;
      };
      await run(action, (rotation) => {
        setValue('');
        notify.success(
          rotation.status === 'AWAITING_APPROVAL'
            ? 'Rotation requested. It starts once it is approved.'
            : 'Rotation started.',
        );
        onOpenChange(false);
        router.push(rotationHref(workspaceId, projectId, environmentId, rotation.id));
      });
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <ResponsiveModal
        open
        onOpenChange={close}
        title={`Rotate ${entry.secret.key}`}
        description={`Replaces the credential in ${entry.environment.name}. The current value becomes an earlier version and stays in the history.`}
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
              {pending
                ? 'Requesting…'
                : preview?.requiresApproval
                  ? 'Request rotation'
                  : 'Start rotation'}
            </Button>
          </>
        }
      >
        {loadError ? (
          <p role="alert" className="text-sm text-danger">
            {loadError}
          </p>
        ) : preview === null ? (
          <LoadingSkeleton variant="text" rows={4} label="Loading rotation requirements…" />
        ) : (
          <form
            id={formId}
            className="flex flex-col gap-4"
            noValidate
            autoComplete="off"
            onSubmit={(e) => void submit(e)}
          >
            {formError ? (
              <p role="alert" className="text-sm text-danger">
                {formError}
              </p>
            ) : null}
            <ul className="flex flex-col gap-1.5 text-sm" aria-label="What this rotation needs">
              <li>
                {manual
                  ? 'Manual credential: you supply the replacement value.'
                  : 'Managed credential: the provider creates the replacement. Nobody sees it.'}
              </li>
              {preview.requiresApproval ? (
                <li data-testid="approval-notice">
                  Approval is required. The rotation waits as a change request until a reviewer
                  approves it.
                </li>
              ) : null}
              {preview.requiresStepUp ? (
                <li>This environment is protected, so your password is asked for first.</li>
              ) : null}
            </ul>
            {manual ? (
              <>
                <FormField
                  label="Replacement value"
                  required
                  error={errors.value}
                  description="Sent once and encrypted on arrival. It is never shown again, here or anywhere else."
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
                <FormField
                  label="Expiry of the replacement"
                  error={errors.expiresAt}
                  description="The date its issuer states, in UTC. Leave empty when it is not known."
                >
                  {(control) => (
                    <Input
                      {...control}
                      type="date"
                      value={valueExpires}
                      onChange={(e) => {
                        setValueExpires(e.target.value);
                      }}
                    />
                  )}
                </FormField>
              </>
            ) : null}
            {preview.overlapSupported ? null : (
              <div
                role="group"
                aria-label="Expected downtime"
                className="flex flex-col gap-2 rounded-md border border-warning-border bg-warning-subtle p-3 text-sm"
              >
                <p className="flex items-start gap-2">
                  <AlertTriangle
                    aria-hidden="true"
                    className="mt-0.5 size-4 shrink-0 text-warning"
                  />
                  This provider cannot keep the old and the new credential valid together. Anything
                  still using the old one fails from the moment the replacement is created until it
                  picks up the new value.
                </p>
                <label htmlFor={downtimeId} className="flex items-center gap-2">
                  <input
                    id={downtimeId}
                    type="checkbox"
                    className="size-4"
                    checked={acceptDowntime}
                    onChange={(e) => {
                      setAcceptDowntime(e.target.checked);
                    }}
                  />
                  I accept the downtime this causes
                </label>
              </div>
            )}
            {preview.targets.length > 0 ? (
              <fieldset className="flex flex-col gap-2">
                <legend className="text-sm leading-none font-medium">
                  Targets synchronised afterwards
                </legend>
                <ul className="flex flex-col gap-1.5" aria-label="Deployment targets">
                  {preview.targets.map((target) => (
                    <li
                      key={target.mappingId}
                      className="flex flex-wrap items-center gap-2 text-sm"
                    >
                      <label className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          className="size-4"
                          checked={targets.includes(target.mappingId)}
                          onChange={(e) => {
                            setTargets((current) =>
                              e.target.checked
                                ? [...current, target.mappingId]
                                : current.filter((id) => id !== target.mappingId),
                            );
                          }}
                        />
                        <span>
                          {target.target}{' '}
                          <span className="text-xs text-muted-foreground">
                            {target.connectionName}, {target.provider}
                          </span>
                        </span>
                      </label>
                      {target.authorized ? null : (
                        <StatusBadge
                          tone="danger"
                          label="You cannot synchronise this"
                          dot={false}
                        />
                      )}
                      {target.needsApproval ? (
                        <StatusBadge tone="warning" label="Needs its own approval" dot={false} />
                      ) : null}
                    </li>
                  ))}
                </ul>
                {unauthorized.length > 0 ? (
                  <p role="alert" className="text-xs text-danger">
                    Untick the targets you cannot synchronise. The request is refused while they are
                    included.
                  </p>
                ) : null}
              </fieldset>
            ) : (
              <p className="text-xs text-muted-foreground">
                No deployment targets are synchronised by this rotation.
              </p>
            )}
            {preview.requiresApproval ? (
              <ReviewerPicker
                options={reviewerOptions}
                selected={reviewers}
                onChange={setReviewers}
                disabled={pending}
              />
            ) : null}
            {errors.reviewerIds ? (
              <p role="alert" className="text-xs text-danger">
                {errors.reviewerIds}
              </p>
            ) : null}
            <FormField
              label="Reason"
              error={errors.reason}
              description="Optional. Shown in the history and to reviewers. Never paste secret values here."
            >
              {(control) => (
                <Textarea
                  {...control}
                  rows={2}
                  maxLength={500}
                  value={reason}
                  onChange={(e) => {
                    setReason(e.target.value);
                  }}
                />
              )}
            </FormField>
          </form>
        )}
      </ResponsiveModal>
      {stepUpDialog}
    </>
  );
}
