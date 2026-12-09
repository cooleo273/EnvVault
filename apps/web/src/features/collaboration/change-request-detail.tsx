'use client';

import type { ChangeRequest, ChangeRequestActivity } from '@envvault/shared';
import { ShieldCheck } from 'lucide-react';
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
import { Textarea } from '@/components/ui/textarea';
import { useStepUp } from '@/features/machines/shared';
import {
  applyChangeRequestAction,
  cancelChangeRequestAction,
  decideChangeRequestAction,
  reviewerOptionsAction,
  setReviewersAction,
  submitChangeRequestAction,
  updateChangeRequestAction,
} from './actions';
import {
  activityLabel,
  describeItem,
  formatDuration,
  operationLabel,
  personName,
  requestStatus,
  when,
} from './format';
import { type PersonOption, ReviewerPicker } from './reviewer-picker';

type Dialog = 'approve' | 'reject' | 'edit' | 'reviewers' | 'apply' | 'cancel' | null;

/** What has to happen next, in one sentence. */
export function nextStep(request: ChangeRequest): string {
  const missing = Math.max(0, request.requiredApprovals - request.approvals);
  if (request.kind === 'SECRET_ROTATION') {
    switch (request.status) {
      case 'PENDING_REVIEW':
        return `Needs ${String(missing)} more ${missing === 1 ? 'approval' : 'approvals'}. The rotation starts by itself once approved; nobody applies it by hand.`;
      case 'APPLIED':
        return 'Approved, and the rotation was released to run. The rotation page shows how it went.';
      case 'REJECTED':
        return 'A reviewer rejected this request. The rotation does not run.';
      case 'CANCELLED':
        return 'This request was cancelled. The rotation does not run.';
      case 'EXPIRED':
        return 'This request expired before it was approved. The rotation does not run.';
      default:
        break;
    }
  }
  switch (request.status) {
    case 'DRAFT':
      return 'This is a draft. Reviewers are asked once it is submitted.';
    case 'PENDING_REVIEW':
      return `Needs ${String(missing)} more ${missing === 1 ? 'approval' : 'approvals'} before it can be applied.`;
    case 'APPROVED':
      return 'Approved. Someone allowed to apply changes in this environment can apply it now.';
    case 'EXECUTING':
      return 'The change is being applied.';
    case 'APPLIED':
      return 'The change was applied.';
    case 'CONFLICTED':
      return 'The environment changed since this was proposed. The requester has to revise the proposal, and it is then reviewed again.';
    case 'FAILED':
      return 'Applying failed and nothing was changed. A new request is needed.';
    case 'REJECTED':
      return 'A reviewer rejected this request. It is closed.';
    case 'CANCELLED':
      return 'This request was cancelled.';
    case 'EXPIRED':
      return 'This request expired before it was applied.';
  }
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="rounded-lg border bg-surface">
      <h3 id={id} className="border-b px-4 py-2.5 text-sm font-semibold">
        {title}
      </h3>
      <div className="px-4 py-3">{children}</div>
    </section>
  );
}

function DecisionDialog({
  workspaceId,
  request,
  decision,
  onOpenChange,
}: {
  workspaceId: string;
  request: ChangeRequest;
  decision: 'approve' | 'reject';
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const formId = useId();
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [pending, setPending] = useState(false);
  const approving = decision === 'approve';

  async function submit(event: React.SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError(undefined);
    try {
      // The revision and digest on screen travel with the decision, so it cannot land on a later proposal.
      const result = await decideChangeRequestAction(
        workspaceId,
        request.project.id,
        request.id,
        decision,
        {
          revision: request.revision,
          proposalDigest: request.proposalDigest,
          ...(comment.trim() ? { comment } : {}),
        },
      );
      if (result.ok) {
        notify.success(result.message ?? 'Decision recorded.');
        onOpenChange(false);
        router.refresh();
        return;
      }
      setError(result.fieldErrors?.comment ?? result.message);
      if (result.code === 'CHANGE_REQUEST_STALE') router.refresh();
    } finally {
      setPending(false);
    }
  }

  return (
    <ResponsiveModal
      open
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
      title={approving ? 'Approve this request' : 'Reject this request'}
      description={
        approving
          ? `Your approval covers revision ${String(request.revision)} only. If the proposal changes, it no longer counts.`
          : 'Rejecting closes the request. The requester has to open a new one.'
      }
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => {
              onOpenChange(false);
            }}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            variant={approving ? 'default' : 'destructive'}
            disabled={pending}
            aria-busy={pending}
          >
            {pending ? 'Saving…' : approving ? 'Approve' : 'Reject'}
          </Button>
        </>
      }
    >
      <form id={formId} noValidate onSubmit={(e) => void submit(e)}>
        <FormField
          label="Comment"
          error={error}
          description="Optional. Shown with your decision. Never paste secret values here."
        >
          {(control) => (
            <Textarea
              {...control}
              rows={3}
              maxLength={2000}
              value={comment}
              onChange={(e) => {
                setComment(e.target.value);
              }}
            />
          )}
        </FormField>
      </form>
    </ResponsiveModal>
  );
}

function EditDialog({
  workspaceId,
  request,
  onOpenChange,
}: {
  workspaceId: string;
  request: ChangeRequest;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const formId = useId();
  const [title, setTitle] = useState(request.title);
  const [description, setDescription] = useState(request.description ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | undefined>();
  const [pending, setPending] = useState(false);

  async function submit(event: React.SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setFormError(undefined);
    try {
      const result = await updateChangeRequestAction(workspaceId, request.project.id, request.id, {
        title,
        description: description.trim() === '' ? null : description,
      });
      if (result.ok) {
        notify.success(result.message ?? 'Saved.');
        onOpenChange(false);
        router.refresh();
        return;
      }
      setErrors(result.fieldErrors ?? {});
      if (!result.fieldErrors) setFormError(result.message);
    } finally {
      setPending(false);
    }
  }

  return (
    <ResponsiveModal
      open
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
      title="Edit request"
      description="The title and description can change without a new review. The proposed changes themselves stay as they are."
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => {
              onOpenChange(false);
            }}
          >
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={pending} aria-busy={pending}>
            {pending ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <form id={formId} className="flex flex-col gap-4" noValidate onSubmit={(e) => void submit(e)}>
        {formError ? (
          <p role="alert" className="text-sm text-danger">
            {formError}
          </p>
        ) : null}
        <FormField label="Title" required error={errors.title}>
          {(control) => (
            <Input
              {...control}
              value={title}
              maxLength={200}
              onChange={(e) => {
                setTitle(e.target.value);
              }}
            />
          )}
        </FormField>
        <FormField
          label="Description"
          error={errors.description}
          description="Never paste secret values here."
        >
          {(control) => (
            <Textarea
              {...control}
              rows={4}
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
              }}
            />
          )}
        </FormField>
      </form>
    </ResponsiveModal>
  );
}

function ReviewersDialog({
  workspaceId,
  request,
  onOpenChange,
}: {
  workspaceId: string;
  request: ChangeRequest;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const [options, setOptions] = useState<PersonOption[] | null>(null);
  const [selected, setSelected] = useState(() => request.reviewers.map((r) => r.user.id));
  const [pending, setPending] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void reviewerOptionsAction(
      workspaceId,
      request.project.id,
      request.environment.id,
      request.kind,
    ).then((result) => {
      if (cancelled) return;
      const eligible = result.ok ? result.data.items : [];
      // Someone already asked stays listed so they can be removed even after losing eligibility.
      const known = new Set(eligible.map((p) => p.id));
      setOptions([
        ...eligible,
        ...request.reviewers.map((r) => r.user).filter((u) => !known.has(u.id)),
      ]);
    });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, request]);

  async function save() {
    setPending(true);
    try {
      const result = await setReviewersAction(workspaceId, request.project.id, request.id, {
        reviewerIds: selected,
      });
      if (result.ok) {
        notify.success(result.message ?? 'Saved.');
        onOpenChange(false);
        router.refresh();
      } else notify.error(result.message);
    } finally {
      setPending(false);
    }
  }

  return (
    <ResponsiveModal
      open
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
      title="Set reviewers"
      description="Choose who is asked to review this request."
      footer={
        <>
          <Button
            variant="outline"
            disabled={pending}
            onClick={() => {
              onOpenChange(false);
            }}
          >
            Cancel
          </Button>
          <Button
            disabled={pending || options === null}
            aria-busy={pending}
            onClick={() => void save()}
          >
            {pending ? 'Saving…' : 'Save reviewers'}
          </Button>
        </>
      }
    >
      <ReviewerPicker
        options={options}
        selected={selected}
        onChange={setSelected}
        disabled={pending}
      />
    </ResponsiveModal>
  );
}

/**
 * One change request: what is proposed, who decided what, and the actions the
 * API says this reader may take. Proposed values never reach the browser; the
 * page shows names, counts and states.
 */
export function ChangeRequestDetail({
  workspaceId,
  request,
  activity,
  rotationLink,
}: {
  workspaceId: string;
  request: ChangeRequest;
  /** Null when the activity could not be loaded. */
  activity: ChangeRequestActivity | null;
  /** For a rotation request: where the rotation can be seen. */
  rotationLink?: { href: string; label: string };
}) {
  const router = useRouter();
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState(false);
  const { run, dialog: stepUpDialog } = useStepUp(
    'Applying this request is a sensitive action. Confirm your password to continue.',
  );
  const projectId = request.project.id;
  const status = requestStatus(request.kind, request.status);
  const isRotation = request.kind === 'SECRET_ROTATION';
  const { viewer } = request;
  const canSubmit = viewer.isRequester && request.status === 'DRAFT';
  const closeDialog = (open: boolean) => {
    if (!open) setDialog(null);
  };

  async function apply() {
    await run(
      () =>
        applyChangeRequestAction(workspaceId, projectId, request.id, {
          revision: request.revision,
          proposalDigest: request.proposalDigest,
        }),
      (result) => {
        if (result.status === 'APPLIED') notify.success('Change applied.');
        else if (result.status === 'CONFLICTED') {
          notify.warning('Not applied: the environment changed since this was proposed.');
        } else notify.error('Applying failed. Nothing was changed.');
        router.refresh();
      },
    );
  }

  async function simple(action: typeof submitChangeRequestAction) {
    setBusy(true);
    try {
      const result = await action(workspaceId, projectId, request.id);
      if (!result.ok) {
        notify.error(result.message);
        throw new Error(result.message);
      }
      if (result.message) notify.success(result.message);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-3 border-b pb-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold tracking-tight">{request.title}</h2>
              <StatusBadge
                tone={status.tone}
                label={status.label}
                data-testid="change-request-status"
              />
              <StatusBadge tone="neutral" label={operationLabel(request.kind)} dot={false} />
            </div>
            <p className="text-sm text-muted-foreground" role="status">
              {nextStep(request)}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {viewer.canReview ? (
              <>
                <Button
                  onClick={() => {
                    setDialog('approve');
                  }}
                >
                  Approve
                </Button>
                <Button
                  variant="outline"
                  onClick={() => {
                    setDialog('reject');
                  }}
                >
                  Reject
                </Button>
              </>
            ) : null}
            {viewer.canApply && !isRotation ? (
              <Button
                onClick={() => {
                  setDialog('apply');
                }}
              >
                Apply
              </Button>
            ) : null}
            {canSubmit ? (
              <Button
                disabled={busy}
                onClick={() => {
                  void simple(submitChangeRequestAction).catch(() => undefined);
                }}
              >
                Submit for review
              </Button>
            ) : null}
            {viewer.canEdit ? (
              <>
                <Button
                  variant="outline"
                  onClick={() => {
                    setDialog('edit');
                  }}
                >
                  Edit
                </Button>
                <Button
                  variant="outline"
                  onClick={() => {
                    setDialog('reviewers');
                  }}
                >
                  Set reviewers
                </Button>
              </>
            ) : null}
            {viewer.canCancel ? (
              <Button
                variant="ghost"
                onClick={() => {
                  setDialog('cancel');
                }}
              >
                Cancel request
              </Button>
            ) : null}
          </div>
        </div>
        {request.description ? (
          <p className="max-w-3xl text-sm break-words whitespace-pre-wrap">{request.description}</p>
        ) : null}
        {viewer.hasDecided ? (
          <p className="text-xs text-muted-foreground">You already reviewed this revision.</p>
        ) : null}
      </div>

      <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-2 text-sm sm:grid-cols-[9rem_1fr_9rem_1fr]">
        <dt className="text-muted-foreground">Environment</dt>
        <dd className="flex flex-wrap items-center gap-1.5">
          {request.environment.name}
          {request.environment.isProtected ? (
            <span className="inline-flex items-center gap-1 rounded-sm border border-protected-border bg-protected-subtle px-1.5 py-px text-2xs font-medium text-protected">
              <ShieldCheck aria-hidden="true" className="size-3" />
              Protected
            </span>
          ) : null}
          <span className="text-xs text-muted-foreground">in {request.project.name}</span>
        </dd>
        <dt className="text-muted-foreground">Requested by</dt>
        <dd>{personName(request.requestedBy)}</dd>
        <dt className="text-muted-foreground">Approvals</dt>
        <dd data-testid="approval-count">
          {request.approvals} of {request.requiredApprovals}
        </dd>
        <dt className="text-muted-foreground">Expires</dt>
        <dd>{request.expiresAt ? when(request.expiresAt) : 'No expiry'}</dd>
        <dt className="text-muted-foreground">Created</dt>
        <dd>{when(request.createdAt)}</dd>
        <dt className="text-muted-foreground">Revision</dt>
        <dd>{request.revision}</dd>
        {request.appliedAt ? (
          <>
            <dt className="text-muted-foreground">{isRotation ? 'Released' : 'Applied'}</dt>
            <dd>
              {when(request.appliedAt)}
              {request.appliedBy ? ` by ${personName(request.appliedBy)}` : ''}
            </dd>
          </>
        ) : null}
      </dl>

      {request.items.length > 0 ? (
        <Section title={`Proposed changes (${String(request.items.length)})`}>
          <ul className="flex flex-col divide-y" aria-label="Proposed changes">
            {request.items.map((item) => {
              const { verb, facts } = describeItem(item);
              return (
                <li key={item.id} className="flex flex-col gap-1 py-2 first:pt-0 last:pb-0">
                  <span className="flex flex-wrap items-center gap-2 text-sm">
                    <StatusBadge
                      tone={item.operation === 'DELETE' ? 'danger' : 'neutral'}
                      label={verb}
                      dot={false}
                    />
                    <span className="font-mono text-xs font-medium">{item.key}</span>
                  </span>
                  {facts.length > 0 ? (
                    <span className="text-xs text-muted-foreground">{facts.join(' · ')}</span>
                  ) : null}
                </li>
              );
            })}
          </ul>
          <p className="mt-3 text-xs text-muted-foreground">
            Proposed values are encrypted when the request is created and are never shown, not even
            to reviewers.
          </p>
        </Section>
      ) : null}

      {isRotation ? (
        <Section title="Credential rotation">
          <dl
            className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-2 text-sm"
            data-testid="rotation-request"
          >
            <dt className="text-muted-foreground">Credential</dt>
            <dd className="font-mono text-xs font-medium break-all">
              {request.summary.keys.join(', ') || 'Not named'}
            </dd>
            {rotationLink ? (
              <>
                <dt className="text-muted-foreground">Rotation</dt>
                <dd>
                  <Link
                    href={rotationLink.href}
                    className="focus-ring rounded-sm font-medium underline"
                  >
                    {rotationLink.label}
                  </Link>
                </dd>
              </>
            ) : null}
          </dl>
          <p className="mt-3 text-xs text-muted-foreground">
            Approving releases the rotation: the replacement is created or was supplied by the
            requester, stored as a new version, and never shown to anyone, reviewers included.
          </p>
        </Section>
      ) : null}

      {request.snapshot ? (
        <Section title="Snapshot restore">
          <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-2 text-sm">
            <dt className="text-muted-foreground">Snapshot</dt>
            <dd>{request.snapshot.name ?? 'Unnamed snapshot'}</dd>
            <dt className="text-muted-foreground">Later variables</dt>
            <dd>
              {request.snapshot.removeAdded
                ? 'Variables added after the snapshot are deleted'
                : 'Variables added after the snapshot are kept'}
            </dd>
          </dl>
        </Section>
      ) : null}

      {request.access ? (
        <Section title="Requested access">
          <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-2 text-sm">
            <dt className="text-muted-foreground">For</dt>
            <dd>{personName(request.access.user)}</dd>
            <dt className="text-muted-foreground">Role</dt>
            <dd className="flex flex-col gap-1">
              {request.access.role.name}
              <span className="font-mono text-2xs text-muted-foreground">
                {request.access.role.permissions.join(', ')}
              </span>
            </dd>
            <dt className="text-muted-foreground">Duration</dt>
            <dd>{formatDuration(request.access.durationMinutes)}</dd>
            <dt className="text-muted-foreground">Reason</dt>
            <dd className="break-words whitespace-pre-wrap">{request.access.reason}</dd>
          </dl>
          <p className="mt-3 text-xs text-muted-foreground">
            Approving grants this access straight away. It ends by itself after the duration.
          </p>
        </Section>
      ) : null}

      {request.outcome ? (
        <Section title="Outcome">
          <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-2 text-sm" data-testid="outcome">
            <dt className="text-muted-foreground">Result</dt>
            <dd>{request.outcome.message ?? status.label}</dd>
            {request.outcome.code ? (
              <>
                <dt className="text-muted-foreground">Code</dt>
                <dd className="font-mono text-xs">{request.outcome.code}</dd>
              </>
            ) : null}
            {request.outcome.applied !== null ? (
              <>
                <dt className="text-muted-foreground">Changes applied</dt>
                <dd>{request.outcome.applied}</dd>
              </>
            ) : null}
            {request.outcome.conflicts.length > 0 ? (
              <>
                <dt className="text-muted-foreground">Conflicts</dt>
                <dd className="font-mono text-xs">{request.outcome.conflicts.join(', ')}</dd>
              </>
            ) : null}
          </dl>
        </Section>
      ) : null}

      <div className="grid gap-5 lg:grid-cols-2">
        <Section title="Reviewers">
          {request.reviewers.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Nobody was asked by name. Anyone allowed to review this environment can decide.
            </p>
          ) : (
            <ul className="flex flex-col gap-2" aria-label="Reviewers">
              {request.reviewers.map((reviewer) => (
                <li key={reviewer.user.id} className="flex flex-wrap items-center gap-2 text-sm">
                  <span>{personName(reviewer.user)}</span>
                  {reviewer.decision === 'APPROVED' ? (
                    <StatusBadge tone="success" label="Approved" />
                  ) : reviewer.decision === 'REJECTED' ? (
                    <StatusBadge tone="danger" label="Rejected" />
                  ) : (
                    <StatusBadge tone="neutral" label="Waiting" />
                  )}
                  {reviewer.eligible ? null : (
                    <StatusBadge tone="warning" label="Can no longer review" dot={false} />
                  )}
                </li>
              ))}
            </ul>
          )}
        </Section>

        <Section title="Decisions">
          {request.decisions.length === 0 ? (
            <p className="text-sm text-muted-foreground">No decisions yet.</p>
          ) : (
            <ul className="flex flex-col divide-y" aria-label="Decisions">
              {request.decisions.map((decision) => (
                <li key={decision.id} className="flex flex-col gap-1 py-2 first:pt-0 last:pb-0">
                  <span className="flex flex-wrap items-center gap-2 text-sm">
                    <span>{personName(decision.reviewer)}</span>
                    <StatusBadge
                      tone={decision.decision === 'APPROVED' ? 'success' : 'danger'}
                      label={decision.decision === 'APPROVED' ? 'Approved' : 'Rejected'}
                    />
                    {decision.current ? null : (
                      <StatusBadge
                        tone="neutral"
                        label={`Superseded, revision ${String(decision.revision)}`}
                        dot={false}
                      />
                    )}
                  </span>
                  {decision.comment ? (
                    <p className="text-sm break-words whitespace-pre-wrap">{decision.comment}</p>
                  ) : null}
                  <span className="text-xs text-muted-foreground">{when(decision.createdAt)}</span>
                </li>
              ))}
            </ul>
          )}
        </Section>
      </div>

      <Section title="Activity">
        {activity === null ? (
          <p className="text-sm text-muted-foreground">The activity could not be loaded.</p>
        ) : activity.items.length === 0 ? (
          <p className="text-sm text-muted-foreground">No activity yet.</p>
        ) : (
          <ol className="flex flex-col gap-2" aria-label="Activity">
            {activity.items.map((event) => (
              <li key={event.id} className="flex flex-wrap items-baseline gap-x-2 text-sm">
                <span className="font-medium">{activityLabel(event.action, request.kind)}</span>
                {event.outcome === 'SUCCESS' ? null : (
                  <StatusBadge
                    tone="danger"
                    label={event.outcome === 'DENIED' ? 'Denied' : 'Failed'}
                    dot={false}
                  />
                )}
                <span className="text-muted-foreground">
                  {event.actor ? personName(event.actor) : 'EnvVault'}
                </span>
                <span className="text-xs text-muted-foreground">{when(event.occurredAt)}</span>
              </li>
            ))}
          </ol>
        )}
      </Section>

      {dialog === 'approve' || dialog === 'reject' ? (
        <DecisionDialog
          workspaceId={workspaceId}
          request={request}
          decision={dialog}
          onOpenChange={closeDialog}
        />
      ) : null}
      {dialog === 'edit' ? (
        <EditDialog workspaceId={workspaceId} request={request} onOpenChange={closeDialog} />
      ) : null}
      {dialog === 'reviewers' ? (
        <ReviewersDialog workspaceId={workspaceId} request={request} onOpenChange={closeDialog} />
      ) : null}
      <ConfirmDialog
        open={dialog === 'apply'}
        onOpenChange={closeDialog}
        title="Apply this request?"
        description={
          request.kind === 'SNAPSHOT_RESTORE'
            ? `${request.environment.name} is restored to the snapshot now. This writes new versions; earlier ones are kept.`
            : `The approved changes are written to ${request.environment.name} now. Each new value becomes a new version; earlier versions are kept.`
        }
        confirmLabel="Apply"
        onConfirm={apply}
      />
      <ConfirmDialog
        open={dialog === 'cancel'}
        onOpenChange={closeDialog}
        title="Cancel this request?"
        description="The request is closed and cannot be reopened. Nothing in the environment changes."
        confirmLabel="Cancel request"
        cancelLabel="Keep request"
        destructive
        onConfirm={() => simple(cancelChangeRequestAction)}
      />
      {stepUpDialog}
    </div>
  );
}
