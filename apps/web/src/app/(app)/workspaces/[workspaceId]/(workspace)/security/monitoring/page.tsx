import type { Metadata } from 'next';
import {
  alertIdFromParams,
  alertQueryFromParams,
  summaryDaysFromParams,
} from '@/features/lifecycle/format';
import { AccessDenied } from '@/features/lifecycle/parts';
import { SecurityMonitoring } from '@/features/lifecycle/security-monitoring';
import { isApiError, withApi } from '@/lib/api/server-api';
import { getWorkspace } from '@/lib/workspaces/server';

export const metadata: Metadata = { title: 'Security Monitoring' };

type SearchParams = Record<string, string | string[] | undefined>;

const DENIED = 'Security monitoring is open to people who can read the audit log.';

/**
 * Alerts, activity counts and detection rules. The API asks for `audit:read`
 * on every call; the check on the workspace here only saves the round trips.
 */
export default async function SecurityMonitoringPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const [{ workspaceId }, raw] = await Promise.all([params, searchParams]);
  const workspace = await getWorkspace(workspaceId);
  if (!workspace.permissions.includes('audit:read')) return <AccessDenied what={DENIED} />;

  const days = summaryDaysFromParams(raw);
  const alertId = alertIdFromParams(raw);
  const canManage = workspace.permissions.includes('security_alert:manage');

  const [summary, alerts, rules, selected, members] = await Promise.all([
    withApi((api) => api.securitySummary(workspaceId, { days })).catch(() => null),
    withApi((api) => api.securityAlerts(workspaceId, alertQueryFromParams(raw))).catch(
      (error: unknown) => (isApiError(error, 'FORBIDDEN') ? ('denied' as const) : null),
    ),
    withApi((api) => api.detectionRules(workspaceId))
      .then((found) => found.items)
      .catch(() => null),
    alertId
      ? withApi((api) => api.securityAlert(workspaceId, alertId)).catch(() => null)
      : Promise.resolve(null),
    canManage
      ? withApi((api) => api.listMembers(workspaceId))
          .then((found) => found.map((m) => ({ id: m.id, user: m.user })))
          .catch(() => [])
      : Promise.resolve([]),
  ]);
  if (alerts === 'denied') return <AccessDenied what={DENIED} />;

  return (
    <SecurityMonitoring
      workspaceId={workspaceId}
      days={days}
      summary={summary}
      alerts={alerts}
      rules={rules}
      selected={selected}
      selectedMissing={alertId !== undefined && selected === null}
      members={members}
      canManage={canManage && !workspace.archivedAt}
    />
  );
}
