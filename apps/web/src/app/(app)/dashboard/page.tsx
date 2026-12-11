import type { SecurityAlert } from '@envvault/shared';
import { Building2, CalendarClock, CheckCheck, GitCompareArrows, ShieldAlert } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { connection } from 'next/server';
import { Suspense } from 'react';
import { ErrorState, LoadingSkeleton } from '@/components/feedback/states';
import { PageHeader } from '@/components/layout/page-header';
import { Button } from '@/components/ui/button';
import { ActivityPanel } from '@/features/overview/activity-panel';
import {
  DriftPanel,
  ExpiringCredentialsPanel,
  OpenAlertsPanel,
  type PanelData,
  WaitingApprovalsPanel,
} from '@/features/overview/panels';
import { StatTiles } from '@/features/overview/stat-tiles';
import { ReceivedInvitations } from '@/features/workspaces/received-invitations';
import { isApiError, withApi } from '@/lib/api/server-api';
import { resolveLanding } from '@/lib/workspaces/landing';
import { getMe, getWorkspace } from '@/lib/workspaces/server';
import { PlatformStatus } from './platform-status';

export const metadata: Metadata = { title: 'Overview' };

const PANEL_ROWS = 5;

async function load<T>(
  run: () => Promise<{ items: readonly T[]; total: number }>,
): Promise<PanelData<T>> {
  try {
    return { kind: 'ready', ...(await run()) };
  } catch (error) {
    return isApiError(error, 'FORBIDDEN')
      ? { kind: 'denied', reason: 'Your role does not include this list.' }
      : { kind: 'error' };
  }
}

/** Expired first: they are already a problem, the rest are about to be one. */
async function ExpiringCredentials({ workspaceId }: { workspaceId: string }) {
  const data = await load(async () => {
    const [expired, soon] = await Promise.all(
      (['EXPIRED', 'EXPIRING_SOON'] as const).map((status) =>
        withApi((api) => api.lifecycle(workspaceId, { status, pageSize: PANEL_ROWS })),
      ),
    );
    return {
      items: [...(expired?.items ?? []), ...(soon?.items ?? [])].slice(0, PANEL_ROWS),
      total: (expired?.total ?? 0) + (soon?.total ?? 0),
    };
  });
  return (
    <ExpiringCredentialsPanel
      workspaceId={workspaceId}
      data={data}
      now={new Date()}
      icon={CalendarClock}
    />
  );
}

async function WaitingApprovals({ workspaceId }: { workspaceId: string }) {
  const data = await load(async () => {
    const inbox = await withApi((api) =>
      api.approvalInbox(workspaceId, { view: 'pending_review', pageSize: PANEL_ROWS }),
    );
    return { items: inbox.items, total: inbox.pendingReview };
  });
  return <WaitingApprovalsPanel workspaceId={workspaceId} data={data} icon={CheckCheck} />;
}

async function Drift({ workspaceId }: { workspaceId: string }) {
  const data = await load(async () => {
    const drift = await withApi((api) => api.workspaceDrift(workspaceId));
    return { items: drift.items.slice(0, PANEL_ROWS), total: drift.items.length };
  });
  return <DriftPanel workspaceId={workspaceId} data={data} icon={GitCompareArrows} />;
}

async function OpenAlerts({ workspaceId, allowed }: { workspaceId: string; allowed: boolean }) {
  const data: PanelData<SecurityAlert> = allowed
    ? await load(async () => {
        const alerts = await withApi((api) =>
          api.securityAlerts(workspaceId, { status: 'OPEN', pageSize: PANEL_ROWS }),
        );
        return { items: alerts.items, total: alerts.total };
      })
    : { kind: 'denied', reason: 'Alerts are shown to people who can read the audit log.' };
  return <OpenAlertsPanel workspaceId={workspaceId} data={data} icon={ShieldAlert} />;
}

const ACTIVITY_DAYS = 30;

/** Hidden when the summary cannot be read: four zeros would claim there is nothing. */
async function Numbers({ workspaceId }: { workspaceId: string }) {
  const summary = await withApi((api) => api.lifecycleSummary(workspaceId)).catch(() => null);
  return summary ? <StatTiles workspaceId={workspaceId} summary={summary} /> : null;
}

async function SecurityActivity({
  workspaceId,
  allowed,
}: {
  workspaceId: string;
  allowed: boolean;
}) {
  const summary = allowed
    ? await withApi((api) => api.securitySummary(workspaceId, { days: ACTIVITY_DAYS })).catch(
        () => null,
      )
    : null;
  return <ActivityPanel workspaceId={workspaceId} summary={summary} />;
}

function PanelSkeleton({ label }: { label: string }) {
  return (
    <div className="rounded-lg border bg-surface p-4">
      <LoadingSkeleton variant="text" rows={4} label={label} />
    </div>
  );
}

/**
 * Landing page after sign-in: what needs attention in the active workspace
 * (restored from the last selection if the user still has access), or
 * onboarding when there is none. Each panel loads and fails on its own.
 */
export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ welcome?: string; left?: string }>;
}) {
  await connection();
  const params = await searchParams;
  const me = await getMe();

  if (!me) {
    return (
      <>
        <PageHeader title="Overview" />
        <div className="rounded-lg border bg-surface">
          <ErrorState
            title="Your workspaces could not be loaded"
            description="The EnvVault API is unavailable. Try again shortly."
          />
        </div>
        <PlatformStatus />
      </>
    );
  }

  const landing = resolveLanding(me);
  if (landing.kind === 'onboarding') redirect('/onboarding');

  const [workspace, invitations] = await Promise.all([
    getWorkspace(landing.workspaceId),
    me.pendingInvitationCount > 0
      ? withApi((api) => api.myInvitations()).catch(() => [])
      : Promise.resolve([]),
  ]);
  const can = (permission: string) => workspace.permissions.includes(permission);
  const base = `/workspaces/${workspace.id}`;

  return (
    <>
      <PageHeader
        title={workspace.name}
        description={
          workspace.description ??
          `Your ${workspace.type === 'PERSONAL' ? 'personal' : 'team'} workspace.`
        }
        breadcrumbs={[{ label: 'Overview' }]}
        actions={
          <>
            <Button variant="outline" asChild>
              <Link href="/workspaces">
                <Building2 aria-hidden="true" />
                All workspaces
              </Link>
            </Button>
            <Button asChild>
              <Link href={base}>Open workspace</Link>
            </Button>
          </>
        }
      />

      {params.welcome ? (
        <p
          role="status"
          className="rounded-md border border-success-border bg-success-subtle px-3 py-2 text-sm text-success"
        >
          Your workspace is ready. Create a project to add the first environment.
        </p>
      ) : null}
      {params.left ? (
        <p role="status" className="rounded-md border bg-surface-muted px-3 py-2 text-sm">
          You left the workspace. Showing another workspace you belong to.
        </p>
      ) : null}

      {invitations.length > 0 ? (
        <section aria-labelledby="invitations-for-you" className="flex flex-col gap-3">
          <h2 id="invitations-for-you" className="text-sm font-semibold">
            Invitations for you
          </h2>
          <ReceivedInvitations invitations={invitations} />
        </section>
      ) : null}

      <Suspense fallback={<PanelSkeleton label="Loading workspace numbers" />}>
        <Numbers workspaceId={workspace.id} />
      </Suspense>

      <Suspense fallback={<PanelSkeleton label="Loading security activity" />}>
        <SecurityActivity workspaceId={workspace.id} allowed={can('audit:read')} />
      </Suspense>

      <div className="grid gap-4 lg:grid-cols-2">
        <Suspense fallback={<PanelSkeleton label="Loading expiring credentials" />}>
          <ExpiringCredentials workspaceId={workspace.id} />
        </Suspense>
        <Suspense fallback={<PanelSkeleton label="Loading approvals" />}>
          <WaitingApprovals workspaceId={workspace.id} />
        </Suspense>
        <Suspense fallback={<PanelSkeleton label="Loading drift" />}>
          <Drift workspaceId={workspace.id} />
        </Suspense>
        <Suspense fallback={<PanelSkeleton label="Loading alerts" />}>
          <OpenAlerts workspaceId={workspace.id} allowed={can('audit:read')} />
        </Suspense>
      </div>

      <PlatformStatus />
    </>
  );
}
