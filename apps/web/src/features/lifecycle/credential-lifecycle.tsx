'use client';

import type { LifecycleEntry, RotationList, RotationProviderInfo } from '@envvault/shared';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useState } from 'react';
import { Pagination } from '@/components/data/pagination';
import { ConfirmDialog } from '@/components/feedback/confirm-dialog';
import { EmptyState } from '@/components/feedback/states';
import { StatusBadge } from '@/components/feedback/status-badge';
import { notify } from '@/components/feedback/toast';
import { Button } from '@/components/ui/button';
import { personName, when } from '@/features/collaboration/format';
import { useStepUp } from '@/features/machines/shared';
import { reportAction } from '@/lib/action-result';
import {
  deleteLifecyclePolicyAction,
  setRotationPausedAction,
  verifyCredentialAction,
} from './actions';
import {
  CATEGORY_LABELS,
  day,
  effectivePolicyRows,
  formatDaysLeft,
  LIFECYCLE_STATUS,
  providerLabel,
  ROTATION_STATUS,
  rotationHref,
  TRIGGER_LABELS,
  VALIDATION_STATUS,
} from './format';
import { ProtectedMark, Section } from './parts';
import { type PersonChoice, PolicyDialog } from './policy-dialog';
import { RotateDialog } from './rotate-dialog';

const EXPIRY_SOURCE = { MANUAL: 'entered by a person', PROVIDER: 'reported by the provider' };

/** One sentence about what the status means for this credential. */
function statusNote(entry: LifecycleEntry): string {
  switch (entry.status) {
    case 'UNKNOWN':
      return 'Nobody has recorded when this credential expires. EnvVault does not guess a date.';
    case 'ACTIVE':
      return 'The recorded expiry is further away than the widest warning threshold.';
    case 'EXPIRING_SOON':
      return 'The recorded expiry is inside a warning threshold.';
    case 'EXPIRED':
      return 'The recorded expiry date has passed.';
    case 'ROTATION_PENDING':
      return 'A rotation is waiting for approval.';
    case 'ROTATING':
      return 'A rotation is under way.';
    case 'VALIDATION_FAILED':
      return 'The last rotation stopped because the replacement did not validate.';
    case 'ROTATION_FAILED':
      return 'The last rotation did not finish.';
    case 'REVOKED':
      return 'This credential was revoked.';
  }
}

export interface CredentialLifecycleProps {
  workspaceId: string;
  entry: LifecycleEntry;
  /** Null when the history could not be loaded. */
  rotations: RotationList | null;
  providers: readonly RotationProviderInfo[];
  /** Workspace members who can be named as owner. Empty for readers who cannot edit the policy. */
  people: readonly PersonChoice[];
  now: string;
}

/**
 * Lifecycle of one credential: status, policy, verification and rotation
 * history. Metadata only; the value is never loaded by this page. Actions
 * follow the `can` flags the API returned for this reader.
 */
export function CredentialLifecycle({
  workspaceId,
  entry,
  rotations,
  providers,
  people,
  now,
}: CredentialLifecycleProps) {
  const router = useRouter();
  const pathname = usePathname();
  const [dialog, setDialog] = useState<'policy' | 'rotate' | 'delete' | null>(null);
  const [busy, setBusy] = useState(false);
  const { run, dialog: stepUpDialog } = useStepUp(
    'Verifying a credential in a protected environment reads it. Confirm your password to continue.',
  );
  const { policy, can } = entry;
  const projectId = entry.project.id;
  const environmentId = entry.environment.id;
  const secretId = entry.secret.id;
  const at = new Date(now);
  const status = LIFECYCLE_STATUS[entry.status];

  async function setPaused(paused: boolean) {
    setBusy(true);
    try {
      await reportAction(
        setRotationPausedAction(workspaceId, projectId, environmentId, secretId, paused),
      );
      router.refresh();
    } catch {
      // reportAction already showed the reason.
    } finally {
      setBusy(false);
    }
  }

  async function verify() {
    setBusy(true);
    try {
      await run(
        () => verifyCredentialAction(workspaceId, projectId, environmentId, secretId),
        (result) => {
          notify.success(`Verification result: ${VALIDATION_STATUS[result.status].label}.`);
          router.refresh();
        },
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <nav aria-label="Back" className="flex flex-wrap gap-x-4 text-sm">
        <Link
          href={`/workspaces/${workspaceId}/projects/${projectId}/environments/${environmentId}`}
          className="focus-ring rounded-sm text-muted-foreground hover:text-foreground"
        >
          Variables of {entry.environment.name}
        </Link>
        <Link
          href={`/workspaces/${workspaceId}/security/lifecycle`}
          className="focus-ring rounded-sm text-muted-foreground hover:text-foreground"
        >
          Secret Lifecycle overview
        </Link>
      </nav>

      <div className="flex flex-col gap-3 border-b pb-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-mono text-base font-semibold break-all">{entry.secret.key}</h3>
            {policy ? (
              <StatusBadge tone={status.tone} label={status.label} data-testid="lifecycle-status" />
            ) : (
              <StatusBadge
                tone="neutral"
                label="No policy"
                dot={false}
                data-testid="lifecycle-status"
              />
            )}
            {entry.rotationDue ? (
              <StatusBadge tone="warning" label="Rotation due" dot={false} />
            ) : null}
            {policy?.paused ? (
              <StatusBadge tone="neutral" label="Schedule paused" dot={false} />
            ) : null}
          </div>
          <p className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
            {entry.project.name}, {entry.environment.name}
            {entry.environment.isProtected ? <ProtectedMark /> : null}
            {entry.secret.currentVersion === null
              ? ''
              : ` · current version ${String(entry.secret.currentVersion)}`}
          </p>
          {policy ? (
            <p className="text-sm text-muted-foreground" role="status">
              {statusNote(entry)}
              {entry.rotationDue
                ? ' The rotation interval has elapsed. That is a policy fact, not a sign the credential stopped working.'
                : ''}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {can.rotate && policy && !entry.activeRotationId ? (
            <Button
              onClick={() => {
                setDialog('rotate');
              }}
            >
              Rotate now
            </Button>
          ) : null}
          {can.manage ? (
            <Button
              variant="outline"
              onClick={() => {
                setDialog('policy');
              }}
            >
              {policy ? 'Edit policy' : 'Create policy'}
            </Button>
          ) : null}
        </div>
      </div>

      {entry.activeRotationId ? (
        <p
          role="status"
          className="rounded-md border border-info-border bg-info-subtle px-3 py-2 text-sm text-info"
        >
          A rotation of this credential is open.{' '}
          <Link
            href={rotationHref(workspaceId, projectId, environmentId, entry.activeRotationId)}
            className="focus-ring rounded-sm font-medium underline"
          >
            View the rotation
          </Link>
        </p>
      ) : null}

      {policy ? (
        <>
          <Section
            title="Policy"
            level={4}
            actions={
              can.manage ? (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      void setPaused(!policy.paused);
                    }}
                  >
                    {policy.paused ? 'Resume schedule' : 'Pause schedule'}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setDialog('delete');
                    }}
                  >
                    Delete policy
                  </Button>
                </>
              ) : null
            }
          >
            <dl
              className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-2 text-sm sm:grid-cols-[9rem_1fr_9rem_1fr]"
              data-testid="policy-summary"
            >
              <dt className="text-muted-foreground">Category</dt>
              <dd>{CATEGORY_LABELS[policy.category]}</dd>
              <dt className="text-muted-foreground">Owner</dt>
              <dd>
                {policy.owner ? personName(policy.owner) : 'Nobody'}
                {policy.ownerTeam ? ` · ${policy.ownerTeam}` : ''}
              </dd>
              <dt className="text-muted-foreground">Expiry</dt>
              <dd data-testid="policy-expiry">
                {policy.expiresAt ? (
                  <>
                    {day(policy.expiresAt)} · {formatDaysLeft(policy.expiresAt, at)}
                    {policy.expirySource ? (
                      <span className="block text-xs text-muted-foreground">
                        {EXPIRY_SOURCE[policy.expirySource]}
                      </span>
                    ) : null}
                  </>
                ) : (
                  'Unknown'
                )}
              </dd>
              <dt className="text-muted-foreground">Rotation</dt>
              <dd>
                {providerLabel(policy, providers)}
                <span className="block text-xs text-muted-foreground">
                  {policy.mode === 'MANUAL'
                    ? 'A person supplies the replacement'
                    : policy.autoRotate
                      ? 'Rotates automatically'
                      : 'Rotates only when someone starts it'}
                </span>
              </dd>
              <dt className="text-muted-foreground">Last rotated</dt>
              <dd>
                {policy.lastRotatedAt ? when(policy.lastRotatedAt) : 'Never through EnvVault'}
              </dd>
              <dt className="text-muted-foreground">Next rotation</dt>
              <dd>
                {policy.paused
                  ? 'Paused'
                  : policy.nextRotationAt
                    ? when(policy.nextRotationAt)
                    : 'Not scheduled'}
              </dd>
              <dt className="text-muted-foreground">Grace period</dt>
              <dd>
                {policy.graceHours === 0
                  ? 'None'
                  : `${String(policy.graceHours)} ${policy.graceHours === 1 ? 'hour' : 'hours'}`}
              </dd>
              <dt className="text-muted-foreground">Notified</dt>
              <dd>
                {policy.notifyUsers.length === 0
                  ? 'Nobody besides the owner'
                  : policy.notifyUsers.map((u) => personName(u)).join(', ')}
              </dd>
            </dl>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full border-collapse text-sm">
                <caption className="pb-1.5 text-left text-xs text-muted-foreground">
                  What applies after inheritance, and where each value comes from
                </caption>
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <th scope="col" className="py-1.5 pr-3 font-medium">
                      Setting
                    </th>
                    <th scope="col" className="py-1.5 pr-3 font-medium">
                      Applies
                    </th>
                    <th scope="col" className="py-1.5 font-medium">
                      Source
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {effectivePolicyRows(policy.effective).map((row) => (
                    <tr key={row.name} className="border-b last:border-b-0">
                      <th scope="row" className="py-1.5 pr-3 text-left font-normal">
                        {row.name}
                      </th>
                      <td className="py-1.5 pr-3">{row.value}</td>
                      <td className="py-1.5 text-muted-foreground">{row.source}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>

          <Section
            title="Verification"
            level={4}
            actions={
              can.rotate ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  aria-busy={busy}
                  onClick={() => {
                    void verify();
                  }}
                >
                  Verify now
                </Button>
              ) : null
            }
          >
            <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="verification">
              {policy.verification.status ? (
                <StatusBadge
                  tone={VALIDATION_STATUS[policy.verification.status].tone}
                  label={VALIDATION_STATUS[policy.verification.status].label}
                />
              ) : (
                <StatusBadge tone="neutral" label="Never checked" dot={false} />
              )}
              <span className="text-muted-foreground">
                {policy.verification.checkedAt
                  ? `Last checked ${when(policy.verification.checkedAt)}`
                  : 'The stored credential has not been checked against its provider.'}
              </span>
            </div>
          </Section>
        </>
      ) : (
        <div className="rounded-lg border bg-surface">
          <EmptyState
            title="No lifecycle policy"
            description={
              can.manage
                ? 'Create a policy to record an owner, an expiry date and how this credential is rotated.'
                : 'Nothing is recorded about the expiry or rotation of this credential. A project admin can add a policy.'
            }
            action={
              can.manage ? (
                <Button
                  onClick={() => {
                    setDialog('policy');
                  }}
                >
                  Create policy
                </Button>
              ) : undefined
            }
          />
        </div>
      )}

      <Section title="Rotation history" level={4}>
        {rotations === null ? (
          <p role="alert" className="text-sm text-muted-foreground">
            The rotation history could not be loaded.
          </p>
        ) : rotations.items.length === 0 ? (
          <p className="text-sm text-muted-foreground">This credential has not been rotated yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <caption className="sr-only">Rotation history</caption>
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    Requested
                  </th>
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    Status
                  </th>
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    Trigger
                  </th>
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    Requested by
                  </th>
                  <th scope="col" className="py-1.5 font-medium">
                    Versions
                  </th>
                </tr>
              </thead>
              <tbody>
                {rotations.items.map((rotation) => (
                  <tr
                    key={rotation.id}
                    className="border-b last:border-b-0"
                    data-testid="rotation-row"
                  >
                    <th scope="row" className="py-1.5 pr-3 text-left font-normal whitespace-nowrap">
                      <Link
                        href={rotationHref(workspaceId, projectId, environmentId, rotation.id)}
                        className="focus-ring rounded-sm font-medium hover:underline"
                      >
                        {when(rotation.createdAt)}
                      </Link>
                    </th>
                    <td className="py-1.5 pr-3">
                      <StatusBadge
                        tone={ROTATION_STATUS[rotation.status].tone}
                        label={ROTATION_STATUS[rotation.status].label}
                      />
                    </td>
                    <td className="py-1.5 pr-3 text-sm">{TRIGGER_LABELS[rotation.trigger]}</td>
                    <td className="py-1.5 pr-3 text-sm">
                      {rotation.requestedBy ? personName(rotation.requestedBy) : 'EnvVault'}
                    </td>
                    <td className="py-1.5 text-sm whitespace-nowrap tabular-nums">
                      {rotation.newVersion === null
                        ? 'No new version'
                        : `${rotation.previousVersion === null ? 'none' : String(rotation.previousVersion)} to ${String(rotation.newVersion)}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {rotations && rotations.total > rotations.pageSize ? (
          <Pagination
            className="mt-3"
            page={rotations.page}
            pageCount={Math.ceil(rotations.total / rotations.pageSize)}
            totalItems={rotations.total}
            pageSize={rotations.pageSize}
            onPageChange={(page) => {
              router.replace(page === 1 ? pathname : `${pathname}?page=${String(page)}`, {
                scroll: false,
              });
            }}
          />
        ) : null}
      </Section>

      {dialog === 'policy' ? (
        <PolicyDialog
          workspaceId={workspaceId}
          entry={entry}
          providers={providers}
          people={people}
          onOpenChange={(open) => {
            if (!open) setDialog(null);
          }}
        />
      ) : null}
      {dialog === 'rotate' ? (
        <RotateDialog
          workspaceId={workspaceId}
          entry={entry}
          onOpenChange={(open) => {
            if (!open) setDialog(null);
          }}
        />
      ) : null}
      <ConfirmDialog
        open={dialog === 'delete'}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
        title="Delete this lifecycle policy?"
        description={`EnvVault stops tracking the expiry and rotation of ${entry.secret.key}. The variable and its versions stay as they are, and the rotation history is kept.`}
        confirmLabel="Delete policy"
        cancelLabel="Keep policy"
        destructive
        onConfirm={async () => {
          await reportAction(
            deleteLifecyclePolicyAction(workspaceId, projectId, environmentId, secretId),
          );
          router.refresh();
        }}
      />
      {stepUpDialog}
    </div>
  );
}
