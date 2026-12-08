'use client';

import type {
  TemporaryAccessGrant,
  TemporaryAccessList,
  TemporaryAccessOptions,
} from '@envvault/shared';
import { Hourglass, LockIcon, PlusIcon } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useId, useState, useTransition } from 'react';
import { type DataTableColumn, DataTable } from '@/components/data/data-table';
import { Pagination } from '@/components/data/pagination';
import { ConfirmDialog } from '@/components/feedback/confirm-dialog';
import { ResponsiveModal } from '@/components/feedback/responsive-modal';
import { EmptyState, ErrorState } from '@/components/feedback/states';
import { StatusBadge } from '@/components/feedback/status-badge';
import { notify } from '@/components/feedback/toast';
import { FormField } from '@/components/forms/form-field';
import { Button } from '@/components/ui/button';
import { NativeSelect, Textarea } from '@/components/ui/textarea';
import { useStepUp } from '@/features/machines/shared';
import { cn } from '@/lib/utils';
import {
  type AccessEnvironmentOption,
  accessEnvironmentsAction,
  grantTemporaryAccessAction,
  requestTemporaryAccessAction,
  revokeTemporaryAccessAction,
  temporaryAccessOptionsAction,
} from './actions';
import {
  changeRequestHref,
  durationOptions,
  formatRemaining,
  GRANT_STATUS,
  personName,
  when,
} from './format';

interface ProjectOption {
  id: string;
  name: string;
}

/**
 * Grants access directly where the reader may, and otherwise asks for it:
 * which of the two applies is the API's answer for the chosen environment.
 */
function AccessDialog({
  workspaceId,
  projects,
  onOpenChange,
}: {
  workspaceId: string;
  projects: readonly ProjectOption[];
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const formId = useId();
  const { run, dialog: stepUpDialog } = useStepUp(
    'Granting access is a sensitive action. Confirm your password to continue.',
  );
  const [projectId, setProjectId] = useState('');
  const [environments, setEnvironments] = useState<AccessEnvironmentOption[] | null>(null);
  const [environmentId, setEnvironmentId] = useState('');
  const [options, setOptions] = useState<TemporaryAccessOptions | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [member, setMember] = useState('');
  const [roleKey, setRoleKey] = useState('');
  const [duration, setDuration] = useState(60);
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [requestedId, setRequestedId] = useState<string | null>(null);

  async function chooseProject(id: string) {
    setProjectId(id);
    setEnvironmentId('');
    setEnvironments(null);
    setOptions(null);
    setLoadError(null);
    if (!id) return;
    const result = await accessEnvironmentsAction(workspaceId, id);
    if (result.ok) setEnvironments(result.data);
    else setLoadError(result.message);
  }

  async function chooseEnvironment(id: string) {
    setEnvironmentId(id);
    setOptions(null);
    setLoadError(null);
    setErrors({});
    if (!id) return;
    const result = await temporaryAccessOptionsAction(workspaceId, projectId, id);
    if (!result.ok) {
      setLoadError(result.message);
      return;
    }
    setOptions(result.data);
    setRoleKey(result.data.roles[0]?.key ?? '');
    setMember('');
    setDuration(Math.min(60, result.data.maxDurationMinutes));
  }

  const granting = options?.canGrant === true;
  const role = options?.roles.find((r) => r.key === roleKey);
  const durations = options ? durationOptions(options.maxDurationMinutes) : [];
  const title = options ? (granting ? 'Grant access' : 'Request access') : 'Temporary access';

  async function submit(event: React.SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!options) return;
    const missing: Record<string, string> = {};
    if (granting && !member) missing.workspaceMembershipId = 'Choose a person';
    if (reason.trim() === '') {
      missing.reason = granting ? 'Say why this access is needed' : 'Say why you need this access';
    }
    setErrors(missing);
    if (Object.keys(missing).length > 0) return;
    setPending(true);
    try {
      if (granting) {
        await run(
          async () => {
            const result = await grantTemporaryAccessAction(workspaceId, projectId, environmentId, {
              workspaceMembershipId: member,
              roleKey,
              durationMinutes: duration,
              reason,
            });
            if (!result.ok && result.fieldErrors) setErrors(result.fieldErrors);
            return result;
          },
          (_, message) => {
            notify.success(message ?? 'Temporary access granted.');
            onOpenChange(false);
            router.refresh();
          },
        );
        return;
      }
      const result = await requestTemporaryAccessAction(workspaceId, projectId, environmentId, {
        roleKey,
        durationMinutes: duration,
        reason,
      });
      if (result.ok) setRequestedId(result.data.changeRequestId);
      else if (result.fieldErrors) setErrors(result.fieldErrors);
      else notify.error(result.message);
    } finally {
      setPending(false);
    }
  }

  if (requestedId) {
    return (
      <ResponsiveModal
        open
        onOpenChange={onOpenChange}
        title="Access requested"
        description="Someone who can grant access to this environment has to approve it. You are notified when they decide."
        footer={
          <>
            <Button
              variant="outline"
              onClick={() => {
                onOpenChange(false);
              }}
            >
              Close
            </Button>
            <Button asChild>
              <Link href={changeRequestHref(workspaceId, projectId, requestedId)}>
                View request
              </Link>
            </Button>
          </>
        }
      />
    );
  }

  return (
    <>
      <ResponsiveModal
        open
        onOpenChange={(next) => {
          if (!pending) onOpenChange(next);
        }}
        title={title}
        description="Access that ends by itself. Choose the environment first: it decides whether you can grant access or have to ask for it."
        className="sm:max-w-xl"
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
              disabled={pending || !options || !roleKey}
              aria-busy={pending}
            >
              {pending ? 'Sending…' : granting ? 'Grant access' : 'Request access'}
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
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField label="Project" required>
              {(control) => (
                <NativeSelect
                  {...control}
                  value={projectId}
                  onChange={(e) => void chooseProject(e.target.value)}
                >
                  <option value="" disabled>
                    Choose…
                  </option>
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </NativeSelect>
              )}
            </FormField>
            <FormField label="Environment" required>
              {(control) => (
                <NativeSelect
                  {...control}
                  value={environmentId}
                  disabled={!environments}
                  onChange={(e) => void chooseEnvironment(e.target.value)}
                >
                  <option value="" disabled>
                    {projectId && !environments && !loadError ? 'Loading…' : 'Choose…'}
                  </option>
                  {(environments ?? []).map((environment) => (
                    <option key={environment.id} value={environment.id}>
                      {environment.name}
                      {environment.isProtected ? ' (protected)' : ''}
                    </option>
                  ))}
                </NativeSelect>
              )}
            </FormField>
          </div>
          {loadError ? (
            <p role="alert" className="text-sm text-danger">
              {loadError}
            </p>
          ) : null}
          {environmentId && !options && !loadError ? (
            <p role="status" className="text-sm text-muted-foreground">
              Loading what can be granted here…
            </p>
          ) : null}
          {options ? (
            <>
              <p className="text-sm text-muted-foreground" role="status">
                {granting
                  ? 'You can grant access here directly.'
                  : 'You cannot grant access here, so this asks for it. Someone who can grant it decides.'}
              </p>
              {granting ? (
                <FormField label="Person" required error={errors.workspaceMembershipId}>
                  {(control) => (
                    <NativeSelect
                      {...control}
                      value={member}
                      onChange={(e) => {
                        setMember(e.target.value);
                      }}
                    >
                      <option value="" disabled>
                        Choose…
                      </option>
                      {options.members.map((m) => (
                        <option key={m.workspaceMembershipId} value={m.workspaceMembershipId}>
                          {m.user.displayName
                            ? `${m.user.displayName} (${m.user.email})`
                            : m.user.email}
                        </option>
                      ))}
                    </NativeSelect>
                  )}
                </FormField>
              ) : null}
              <div className="grid gap-4 sm:grid-cols-2">
                <FormField
                  label="Role"
                  required
                  error={errors.roleKey}
                  description={role?.description ?? undefined}
                >
                  {(control) => (
                    <NativeSelect
                      {...control}
                      value={roleKey}
                      onChange={(e) => {
                        setRoleKey(e.target.value);
                      }}
                    >
                      {options.roles.map((r) => (
                        <option key={r.key} value={r.key}>
                          {r.name}
                        </option>
                      ))}
                    </NativeSelect>
                  )}
                </FormField>
                <FormField label="Duration" required error={errors.durationMinutes}>
                  {(control) => (
                    <NativeSelect
                      {...control}
                      value={duration}
                      onChange={(e) => {
                        setDuration(Number(e.target.value));
                      }}
                    >
                      {durations.map((d) => (
                        <option key={d.minutes} value={d.minutes}>
                          {d.label}
                        </option>
                      ))}
                    </NativeSelect>
                  )}
                </FormField>
              </div>
              {role ? (
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs text-muted-foreground">Permissions of {role.name}:</span>
                  <ul className="flex flex-wrap gap-1.5" aria-label={`Permissions of ${role.name}`}>
                    {role.permissions.map((permission) => (
                      <li
                        key={permission}
                        className="rounded-sm border px-1.5 py-0.5 font-mono text-2xs"
                      >
                        {permission}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <FormField
                label="Reason"
                required
                error={errors.reason}
                description="Recorded with the access and shown to whoever reviews it."
              >
                {(control) => (
                  <Textarea
                    {...control}
                    rows={3}
                    maxLength={1000}
                    value={reason}
                    onChange={(e) => {
                      setReason(e.target.value);
                    }}
                  />
                )}
              </FormField>
            </>
          ) : null}
        </form>
      </ResponsiveModal>
      {stepUpDialog}
    </>
  );
}

/**
 * Temporary access in one workspace: what the reader holds and what they may
 * manage. Expiry is enforced by the API; the remaining time shown here is the
 * server's answer at load.
 */
export function TemporaryAccess({
  workspaceId,
  list,
  projects,
  archived,
}: {
  workspaceId: string;
  /** Null when loading the list failed. */
  list: TemporaryAccessList | null;
  projects: readonly ProjectOption[];
  archived: boolean;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [loading, startTransition] = useTransition();
  const [dialogOpen, setDialogOpen] = useState(false);
  const status = params.get('status') ?? 'active';
  const projectId = params.get('projectId') ?? '';

  function update(changes: Record<string, string | null>) {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(changes)) {
      if (value === null || value === '') next.delete(key);
      else next.set(key, value);
    }
    if (!('page' in changes)) next.delete('page');
    startTransition(() => {
      router.replace(`${pathname}${next.size ? `?${next.toString()}` : ''}`, { scroll: false });
    });
  }

  const columns: DataTableColumn<TemporaryAccessGrant>[] = [
    {
      id: 'person',
      header: 'Person',
      isRowHeader: true,
      cell: (grant) => (
        <span className="flex flex-col text-sm">
          <span className="font-medium">
            {personName(grant.user)}
            {grant.viewer.isRecipient ? ' (you)' : ''}
          </span>
          {grant.user.displayName ? (
            <span className="text-xs text-muted-foreground">{grant.user.email}</span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'role',
      header: 'Role and permissions',
      className: 'min-w-56',
      cell: (grant) => (
        <span className="flex flex-col gap-0.5">
          <span className="text-sm">{grant.role.name}</span>
          <span className="font-mono text-2xs break-words text-muted-foreground">
            {grant.role.permissions.join(', ')}
          </span>
        </span>
      ),
    },
    {
      id: 'environment',
      header: 'Environment',
      cell: (grant) => (
        <span className="flex flex-col text-xs">
          <span className="flex items-center gap-1">
            {grant.environment.name}
            {grant.environment.isProtected ? (
              <>
                <LockIcon aria-hidden="true" className="size-3 text-warning" />
                <span className="sr-only">, protected</span>
              </>
            ) : null}
          </span>
          <span className="text-muted-foreground">{grant.project.name}</span>
        </span>
      ),
    },
    {
      id: 'reason',
      header: 'Reason',
      hideBelow: 'md',
      className: 'max-w-64',
      cell: (grant) => <span className="text-xs break-words">{grant.reason}</span>,
    },
    {
      id: 'grantedBy',
      header: 'Granted by',
      hideBelow: 'lg',
      cell: (grant) => <span className="text-xs">{personName(grant.grantedBy)}</span>,
    },
    {
      id: 'remaining',
      header: 'Time remaining',
      cell: (grant) => (
        <span className="flex flex-col gap-0.5">
          <StatusBadge
            tone={GRANT_STATUS[grant.status].tone}
            label={GRANT_STATUS[grant.status].label}
          />
          <span
            className="text-xs whitespace-nowrap text-muted-foreground"
            title={`Until ${when(grant.expiresAt)}`}
          >
            {grant.status === 'ACTIVE'
              ? formatRemaining(grant.remainingSeconds)
              : grant.status === 'REVOKED'
                ? `Revoked ${when(grant.revokedAt)}`
                : `Ended ${when(grant.expiresAt)}`}
          </span>
        </span>
      ),
    },
    {
      id: 'actions',
      header: 'Actions',
      align: 'end',
      cell: (grant) =>
        grant.viewer.canRevoke && grant.status === 'ACTIVE' ? (
          <ConfirmDialog
            title={`Revoke access for ${personName(grant.user)}?`}
            description={`${grant.role.name} on ${grant.environment.name} ends immediately.`}
            confirmLabel="Revoke"
            destructive
            onConfirm={async () => {
              const result = await revokeTemporaryAccessAction(
                workspaceId,
                grant.project.id,
                grant.environment.id,
                grant.id,
              );
              if (!result.ok) {
                notify.error(result.message);
                throw new Error(result.message);
              }
              notify.success(result.message ?? 'Access revoked.');
              router.refresh();
            }}
            trigger={
              <Button
                variant="ghost"
                size="sm"
                aria-label={`Revoke access for ${personName(grant.user)}`}
              >
                Revoke
              </Button>
            }
          />
        ) : null,
    },
  ];

  return (
    <section aria-labelledby="temporary-access-heading" className="flex flex-col gap-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex flex-col gap-1">
          <h2 id="temporary-access-heading" className="text-base font-semibold">
            Temporary access
          </h2>
          <p className="max-w-2xl text-sm text-muted-foreground">
            Environment access that ends by itself. You see the access you hold and the access you
            can manage.
          </p>
        </div>
        {projects.length > 0 && !archived ? (
          <Button
            onClick={() => {
              setDialogOpen(true);
            }}
          >
            <PlusIcon aria-hidden="true" />
            Grant or request access
          </Button>
        ) : null}
      </div>
      <div aria-busy={loading} className={cn('transition-opacity', loading && 'opacity-60')}>
        <DataTable
          caption="Temporary access"
          columns={columns}
          data={list?.items ?? []}
          getRowId={(grant) => grant.id}
          pageSize={false}
          status={list ? 'ready' : 'error'}
          emptyState={
            <EmptyState
              icon={Hourglass}
              title={status === 'active' ? 'No active temporary access' : 'Nothing to show'}
              description="Access granted for a limited time shows up here until it ends."
            />
          }
          errorState={
            <ErrorState
              title="Temporary access could not be loaded"
              onRetry={() => {
                router.refresh();
              }}
            />
          }
          toolbar={
            <>
              <NativeSelect
                aria-label="Status"
                value={status}
                className="h-control-sm w-auto"
                onChange={(e) => {
                  update({ status: e.target.value === 'active' ? null : e.target.value });
                }}
              >
                <option value="active">Active</option>
                <option value="expired">Expired</option>
                <option value="revoked">Revoked</option>
                <option value="all">All</option>
              </NativeSelect>
              {projects.length > 0 ? (
                <NativeSelect
                  aria-label="Project"
                  value={projectId}
                  className="h-control-sm w-auto"
                  onChange={(e) => {
                    update({ projectId: e.target.value || null });
                  }}
                >
                  <option value="">All projects</option>
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </NativeSelect>
              ) : null}
            </>
          }
        />
      </div>
      {list && list.total > list.pageSize ? (
        <Pagination
          page={list.page}
          pageCount={Math.ceil(list.total / list.pageSize)}
          totalItems={list.total}
          pageSize={list.pageSize}
          onPageChange={(page) => {
            update({ page: page === 1 ? null : String(page) });
          }}
        />
      ) : null}
      {dialogOpen ? (
        <AccessDialog workspaceId={workspaceId} projects={projects} onOpenChange={setDialogOpen} />
      ) : null}
    </section>
  );
}
