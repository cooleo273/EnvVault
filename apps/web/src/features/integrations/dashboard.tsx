import type { IntegrationSummary, SyncJob } from '@envvault/shared';
import { ChevronRight, Container, Cloud, Triangle, Workflow } from 'lucide-react';
import Link from 'next/link';
import { StatusBadge } from '@/components/feedback/status-badge';
import { HEALTH, JOB_STATUS, TRIGGER_LABELS, utc } from './status';

const ICONS = {
  vercel: Triangle,
  github_actions: Workflow,
  docker: Container,
  cloud_runtime: Cloud,
} as const;

const DETAILS: Record<IntegrationSummary['providers'][number]['connectionKind'], string> = {
  stored_credential: 'Connected with a stored token, checked against the provider.',
  federated_binding:
    'Trust rules evaluated per workflow run. Nothing stays connected between runs.',
  runtime_client: 'Applications fetch values with a machine identity. Nothing to monitor here.',
};

function Figure({ label, value, href }: { label: string; value: number; href?: string }) {
  const body = (
    <>
      <span className="text-lg font-semibold tabular-nums">{value}</span>
      <span className="text-xs text-muted-foreground">{label}</span>
    </>
  );
  return href ? (
    <Link href={href} className="focus-ring flex flex-col rounded-md border p-3 hover:bg-muted">
      {body}
    </Link>
  ) : (
    <div className="flex flex-col rounded-md border p-3">{body}</div>
  );
}

/** Real records only: a provider without a health API shows no health at all. */
export function IntegrationDashboard({
  summary,
  recent,
  base,
  canSeeBindings,
}: {
  summary: IntegrationSummary;
  recent: SyncJob[];
  base: string;
  canSeeBindings: boolean;
}) {
  const links: Partial<Record<string, string>> = {
    vercel: `${base}/vercel`,
    ...(canSeeBindings ? { github_actions: `${base}/github-actions` } : {}),
  };
  return (
    <section aria-labelledby="integrations-heading" className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h2 id="integrations-heading" className="text-base font-semibold">
          Integrations
        </h2>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Connect delivery systems to this project. Connecting never grants access to values:
          copying values out of EnvVault needs export permission on each environment.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Figure label="Jobs pending" value={summary.totals.pendingJobs} href={`${base}/jobs`} />
        <Figure
          label="Approvals pending"
          value={summary.totals.pendingApprovals}
          href={`${base}/approvals`}
        />
        <Figure label="Failed in 24 hours" value={summary.totals.failedLast24Hours} />
        <Figure label="Rules on" value={summary.totals.enabledRules} href={`${base}/automation`} />
      </div>

      <ul className="divide-y rounded-md border" aria-label="Providers">
        {summary.providers.map((provider) => {
          const Icon = ICONS[provider.key];
          const href = links[provider.key];
          const content = (
            <>
              <Icon aria-hidden="true" className="size-5 shrink-0" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm font-medium">{provider.label}</span>
                <span className="text-xs text-muted-foreground">
                  {DETAILS[provider.connectionKind]}
                </span>
              </span>
              {provider.configured !== null ? (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {provider.configured} configured
                </span>
              ) : null}
            </>
          );
          return (
            <li key={provider.key}>
              {href ? (
                <Link
                  href={href}
                  className="focus-ring flex items-center gap-3 px-3 py-3 hover:bg-muted"
                >
                  {content}
                  <ChevronRight aria-hidden="true" className="size-4" />
                </Link>
              ) : (
                <div className="flex items-center gap-3 px-3 py-3">{content}</div>
              )}
            </li>
          );
        })}
      </ul>

      {summary.connections.length > 0 ? (
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full min-w-[42rem] text-sm">
            <caption className="sr-only">Connections</caption>
            <thead className="bg-muted text-left text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">
                  Connection
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Health
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Mappings
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Last success
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Last failure
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  Pending
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {summary.connections.map((c) => (
                <tr key={c.id}>
                  <td className="px-3 py-2">
                    <span className="flex flex-col">
                      <span className="font-medium">{c.name}</span>
                      <span className="text-xs text-muted-foreground">
                        {c.linkedProject ?? 'No project linked'} ·{' '}
                        <Link className="focus-ring underline" href={`${base}/vercel`}>
                          Manage
                        </Link>
                      </span>
                    </span>
                  </td>
                  <td className="px-3 py-2">
                    <StatusBadge tone={HEALTH[c.health].tone} label={HEALTH[c.health].label} />
                  </td>
                  <td className="px-3 py-2 text-sm">
                    {c.mappings.length === 0 ? (
                      <span className="text-muted-foreground">None</span>
                    ) : (
                      <ul>
                        {c.mappings.map((m) => (
                          <li key={m.id}>
                            {m.environment.name} to {m.target}
                          </li>
                        ))}
                      </ul>
                    )}
                  </td>
                  <td className="px-3 py-2 text-sm">{utc(c.lastSuccessfulSyncAt)}</td>
                  <td className="px-3 py-2 text-sm">{utc(c.lastFailedSyncAt)}</td>
                  <td className="px-3 py-2 text-right text-sm tabular-nums">
                    {c.pendingJobs + c.pendingApprovals}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {recent.length > 0 ? (
        <section aria-labelledby="recent-heading" className="flex flex-col gap-2">
          <h3 id="recent-heading" className="text-sm font-semibold">
            Recent activity
          </h3>
          <ul className="divide-y rounded-md border text-sm" aria-label="Recent activity">
            {recent.map((job) => (
              <li key={job.id}>
                <Link
                  href={`${base}/jobs/${job.id}`}
                  className="focus-ring flex flex-wrap items-center justify-between gap-2 px-3 py-2 hover:bg-muted"
                >
                  <span className="text-sm">
                    {job.rule?.name ?? TRIGGER_LABELS[job.trigger]} · {utc(job.createdAt)}
                  </span>
                  <StatusBadge
                    tone={JOB_STATUS[job.status].tone}
                    label={JOB_STATUS[job.status].label}
                  />
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <nav aria-label="Integration tools" className="flex flex-wrap gap-4 text-sm">
        <Link className="focus-ring underline" href={`${base}/jobs`}>
          Synchronisation history
        </Link>
        <Link className="focus-ring underline" href={`${base}/automation`}>
          Automation rules
        </Link>
        <Link className="focus-ring underline" href={`${base}/approvals`}>
          Approvals
        </Link>
      </nav>
    </section>
  );
}
