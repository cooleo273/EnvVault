import type { EnvironmentSummary, Paginated, SyncAttempt, SyncJob } from '@envvault/shared';
import { SYNC_JOB_STATUSES } from '@envvault/shared';
import Link from 'next/link';
import { EmptyState } from '@/components/feedback/states';
import { StatusBadge } from '@/components/feedback/status-badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/textarea';
import { JOB_STATUS, TRIGGER_LABELS, utc } from './status';

const inputClass = 'flex flex-col gap-1 text-xs text-muted-foreground';

export interface JobFilters {
  status?: string | undefined;
  environmentId?: string | undefined;
  provider?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  search?: string | undefined;
}

function outcome(job: SyncJob): string {
  const parts = Object.entries(job.counts).map(([k, n]) => `${String(n)} ${k.replace('_', ' ')}`);
  return parts.length > 0 ? parts.join(', ') : 'Nothing written';
}

export function JobHistory({
  jobs,
  environments,
  filters,
  base,
}: {
  jobs: Paginated<SyncJob>;
  environments: EnvironmentSummary[];
  filters: JobFilters;
  base: string;
}) {
  const names = new Map(environments.map((e) => [e.id, e.name]));
  const pages = Math.max(1, Math.ceil(jobs.total / jobs.pageSize));
  const query = (page: number) => {
    const params = new URLSearchParams();
    const given: Record<string, string | undefined> = { ...filters };
    for (const [key, value] of Object.entries(given)) if (value) params.set(key, value);
    params.set('page', String(page));
    return `?${params.toString()}`;
  };
  return (
    <section aria-labelledby="jobs-heading" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 id="jobs-heading" className="text-base font-semibold">
          Synchronisation history
        </h2>
        <p className="text-sm text-muted-foreground">
          Key names and outcomes only. Values and provider tokens are never stored here. Times are
          in UTC.
        </p>
      </div>
      <form method="get" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
        <label className={inputClass}>
          Provider
          <NativeSelect name="provider" defaultValue={filters.provider ?? ''}>
            <option value="">All</option>
            <option value="vercel">Vercel</option>
          </NativeSelect>
        </label>
        <label className={inputClass}>
          Environment
          <NativeSelect name="environmentId" defaultValue={filters.environmentId ?? ''}>
            <option value="">All</option>
            {environments.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </NativeSelect>
        </label>
        <label className={inputClass}>
          Status
          <NativeSelect name="status" defaultValue={filters.status ?? ''}>
            <option value="">All</option>
            {SYNC_JOB_STATUSES.map((s) => (
              <option key={s} value={s}>
                {JOB_STATUS[s].label}
              </option>
            ))}
          </NativeSelect>
        </label>
        <label className={inputClass}>
          From
          <Input type="date" name="from" defaultValue={filters.from ?? ''} />
        </label>
        <label className={inputClass}>
          To
          <Input type="date" name="to" defaultValue={filters.to ?? ''} />
        </label>
        <label className={inputClass}>
          Search
          <Input type="search" name="search" defaultValue={filters.search ?? ''} />
        </label>
        <div className="sm:col-span-2 lg:col-span-6">
          <Button type="submit" variant="outline" size="sm">
            Apply filters
          </Button>
        </div>
      </form>
      {jobs.items.length === 0 ? (
        <EmptyState
          title="No synchronisation jobs"
          description="Jobs appear here once a sync is queued."
        />
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full min-w-[44rem] text-sm">
            <caption className="sr-only">Jobs</caption>
            <thead className="bg-muted text-left text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">
                  Status
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Source
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Trigger
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Outcome
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Created
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {jobs.items.map((job) => (
                <tr key={job.id}>
                  <td className="px-3 py-2">
                    <Link className="focus-ring" href={`${base}/${job.id}`}>
                      <StatusBadge
                        tone={JOB_STATUS[job.status].tone}
                        label={JOB_STATUS[job.status].label}
                      />
                    </Link>
                  </td>
                  <td className="px-3 py-2 text-sm">
                    {names.get(job.environmentId) ?? 'Removed environment'}
                  </td>
                  <td className="px-3 py-2 text-sm">
                    {job.rule ? job.rule.name : TRIGGER_LABELS[job.trigger]}
                  </td>
                  <td className="px-3 py-2 text-sm">{outcome(job)}</td>
                  <td className="px-3 py-2 text-sm">{utc(job.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {pages > 1 ? (
        <nav aria-label="Pages" className="flex items-center gap-3 text-sm">
          {jobs.page > 1 ? <Link href={query(jobs.page - 1)}>Previous</Link> : null}
          <span className="text-muted-foreground">
            Page {jobs.page} of {pages}
          </span>
          {jobs.page < pages ? <Link href={query(jobs.page + 1)}>Next</Link> : null}
        </nav>
      ) : null}
    </section>
  );
}

const ATTEMPT_TONES: Record<SyncAttempt['status'], 'success' | 'warning' | 'danger' | 'neutral'> = {
  RUNNING: 'neutral',
  SUCCEEDED: 'success',
  PARTIAL: 'warning',
  FAILED: 'danger',
  CANCELLED: 'neutral',
  LOST: 'danger',
};

const OUTCOME_TONES: Record<string, 'success' | 'warning' | 'danger' | 'neutral'> = {
  written: 'success',
  removed: 'success',
  unchanged: 'neutral',
  skipped: 'neutral',
  failed: 'danger',
  not_attempted: 'warning',
  uncertain: 'danger',
};

export function JobDetail({
  job,
  attempts,
  environment,
  actions,
}: {
  job: SyncJob;
  attempts: SyncAttempt[];
  environment: string;
  actions: React.ReactNode;
}) {
  const rows: [string, React.ReactNode][] = [
    ['Job', <code key="id">{job.id}</code>],
    ['Source', environment],
    ['Trigger', job.rule ? `Rule: ${job.rule.name}` : TRIGGER_LABELS[job.trigger]],
    ['Requested by', job.requestedBy?.email ?? 'Removed user'],
    ['Reason', job.reason ?? 'None given'],
    ['Attempts', `${String(job.attempt)} of ${String(job.maxAttempts)}`],
    ['Created', utc(job.createdAt)],
    ['Started', utc(job.startedAt)],
    ['Finished', utc(job.finishedAt)],
    ...(job.status === 'RETRY_SCHEDULED'
      ? ([['Next attempt', utc(job.scheduledAt)]] as [string, React.ReactNode][])
      : []),
  ];
  const uncertain = job.items.some((i) => i.outcome === 'uncertain');
  return (
    <section aria-labelledby="job-heading" className="flex flex-col gap-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <h2 id="job-heading" className="flex items-center gap-2 text-base font-semibold">
          Synchronisation job
          <StatusBadge tone={JOB_STATUS[job.status].tone} label={JOB_STATUS[job.status].label} />
        </h2>
        {actions}
      </div>
      {job.errorMessage ? (
        <p className="text-sm" role="status">
          {job.errorMessage}
          {job.errorCode ? ` (${job.errorCode})` : ''}
        </p>
      ) : null}
      {uncertain ? (
        <p className="rounded-md border p-3 text-sm">
          The worker stopped during a write, so EnvVault cannot tell whether it reached the
          provider. It was left alone. Open a preview to see what the provider holds, then decide.
        </p>
      ) : null}
      {job.redeployRequired ? (
        <p className="text-sm text-muted-foreground">
          Redeploy for the changes to reach running deployments.
        </p>
      ) : null}
      <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[10rem_1fr]">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="break-all">{value}</dd>
          </div>
        ))}
      </dl>
      {job.items.length > 0 ? (
        <ul className="divide-y rounded-md border text-sm" aria-label="Variables">
          {job.items.map((item) => (
            <li key={item.key} className="flex items-center justify-between gap-2 px-3 py-1.5">
              <span className="break-all font-mono text-sm">{item.key}</span>
              <StatusBadge
                tone={OUTCOME_TONES[item.outcome] ?? 'neutral'}
                label={`${item.outcome.replace('_', ' ')}${item.errorCode ? ` (${item.errorCode})` : ''}`}
              />
            </li>
          ))}
        </ul>
      ) : null}
      <h3 className="text-sm font-semibold">Attempts</h3>
      {attempts.length === 0 ? (
        <p className="text-sm text-muted-foreground">No attempt has started yet.</p>
      ) : (
        <ol className="divide-y rounded-md border text-sm">
          {attempts.map((a) => (
            <li key={a.id} className="flex flex-col gap-1 px-3 py-2">
              <span className="flex items-center gap-2">
                Attempt {a.number}
                <StatusBadge tone={ATTEMPT_TONES[a.status]} label={a.status.toLowerCase()} />
              </span>
              <span className="text-xs text-muted-foreground">
                {utc(a.startedAt)}
                {a.errorCode ? ` · ${a.errorCode}` : ''}
                {a.uncertainKey ? ` · outcome of ${a.uncertainKey} unknown` : ''}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
