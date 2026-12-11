import type { ApprovalInboxItem, SecurityAlert, WorkspaceDrift } from '@envvault/shared';
import { render, screen, within } from '@testing-library/react';
import { Bell } from 'lucide-react';
import { describe, expect, it } from 'vitest';
import { DriftPanel, OpenAlertsPanel, WaitingApprovalsPanel } from './panels';

const W = '0199f000-0000-7000-8000-0000000000a1';
const P = '0199f000-0000-7000-8000-0000000000a2';
const E = '0199f000-0000-7000-8000-0000000000a3';

const request: ApprovalInboxItem = {
  source: 'change_request',
  id: '0199f000-0000-7000-8000-0000000000b1',
  title: 'Update SYNTHETIC_KEY',
  operation: 'SECRET_CHANGE',
  status: 'PENDING_REVIEW',
  project: { id: P, name: 'Payments API' },
  environment: { id: E, name: 'Production', isProtected: true },
  requestedBy: null,
  requiredApprovals: 2,
  approvals: 1,
  createdAt: '2026-12-01T10:00:00.000Z',
  expiresAt: null,
  link: `/workspaces/${W}/projects/${P}/change-requests/0199f000-0000-7000-8000-0000000000b1`,
  viewer: { isRequester: false, canReview: true },
};

const drifted: WorkspaceDrift['items'][number] = {
  mappingId: '0199f000-0000-7000-8000-0000000000c1',
  integrationId: '0199f000-0000-7000-8000-0000000000c2',
  integrationName: 'Vercel Preview',
  projectId: P,
  projectName: 'Payments API',
  environmentId: E,
  environmentName: 'Staging',
  isProtected: false,
  status: 'DRIFTED',
  differences: 3,
  checkedAt: '2026-12-01T10:00:00.000Z',
};

describe('overview panels', () => {
  it('lists what waits for review with a link to each request and a count', () => {
    render(
      <WaitingApprovalsPanel
        workspaceId={W}
        icon={Bell}
        data={{ kind: 'ready', items: [request], total: 4 }}
      />,
    );
    const panel = screen.getByRole('region', { name: 'Approvals waiting for you' });
    expect(within(panel).getByTestId('overview-waiting-approvals-count')).toHaveTextContent('4');
    expect(within(panel).getByRole('link', { name: /Update SYNTHETIC_KEY/ })).toHaveAttribute(
      'href',
      request.link,
    );
    expect(within(panel).getByText('1 of 2 approvals')).toBeInTheDocument();
    expect(within(panel).getByText(/in Payments API \/ Production/)).toBeInTheDocument();
    // Three more than the rows shown.
    expect(within(panel).getByRole('link', { name: /3 more/ })).toHaveAttribute(
      'href',
      `/workspaces/${W}/approvals`,
    );
  });

  it('says so when nothing needs attention', () => {
    render(
      <WaitingApprovalsPanel
        workspaceId={W}
        icon={Bell}
        data={{ kind: 'ready', items: [], total: 0 }}
      />,
    );
    expect(screen.getByText('Nothing is waiting for your review.')).toBeInTheDocument();
    expect(screen.getByTestId('overview-waiting-approvals-count')).toHaveTextContent('0');
  });

  it('keeps a failed list inside its own panel and never shows a zero for it', () => {
    render(<OpenAlertsPanel workspaceId={W} icon={Bell} data={{ kind: 'error' }} />);
    expect(screen.getByRole('alert')).toHaveTextContent('could not be loaded');
    expect(screen.queryByTestId('overview-open-alerts-count')).not.toBeInTheDocument();
  });

  it('explains a refused list without a link into it', () => {
    render(
      <OpenAlertsPanel
        workspaceId={W}
        icon={Bell}
        data={{ kind: 'denied', reason: 'Alerts are shown to people who can read the audit log.' }}
      />,
    );
    const panel = screen.getByRole('region', { name: 'Open alerts' });
    expect(within(panel).getByText(/read the audit log/)).toBeInTheDocument();
    expect(within(panel).queryByRole('link')).not.toBeInTheDocument();
  });

  it('names the severity of an alert in words and opens the alert', () => {
    const alert = {
      id: '0199f000-0000-7000-8000-0000000000d1',
      title: 'A rotation failed',
      severity: 'HIGH',
      project: { id: P, name: 'Payments API' },
      environment: { id: E, name: 'Development', isProtected: false },
      lastSeenAt: '2026-12-01T10:00:00.000Z',
    } as SecurityAlert;
    render(
      <OpenAlertsPanel
        workspaceId={W}
        icon={Bell}
        data={{ kind: 'ready', items: [alert], total: 1 }}
      />,
    );
    expect(screen.getByText('High')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /A rotation failed/ })).toHaveAttribute(
      'href',
      `/workspaces/${W}/security/monitoring?alert=${alert.id}`,
    );
  });

  it('counts differences for a drifted environment and tells a missing target apart', () => {
    render(
      <DriftPanel
        workspaceId={W}
        icon={Bell}
        data={{
          kind: 'ready',
          items: [
            drifted,
            {
              ...drifted,
              mappingId: 'm2',
              environmentName: 'Production',
              status: 'TARGET_MISSING',
            },
          ],
          total: 2,
        }}
      />,
    );
    expect(screen.getByText('3 differences')).toBeInTheDocument();
    expect(screen.getByText('Target missing')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Payments API \/ Staging/ })).toHaveAttribute(
      'href',
      `/workspaces/${W}/projects/${P}/integrations`,
    );
  });
});
