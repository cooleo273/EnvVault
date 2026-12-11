import type { WorkspaceSearch } from '@envvault/shared';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette } from './command-palette';
import { ProjectTree } from './project-tree';
import type { NavigationTree, SearchResult } from './types';

const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

const WS = '0190f5a2-0000-7000-8000-000000000001';
const PROJECT = '0190f5a2-0000-7000-8000-000000000002';
const OTHER = '0190f5a2-0000-7000-8000-000000000003';
const DEV = '0190f5a2-0000-7000-8000-000000000004';
const PROD = '0190f5a2-0000-7000-8000-000000000005';
const SECRET = '0190f5a2-0000-7000-8000-000000000006';
const workspace = { id: WS, name: 'Acme' };

const tree: NavigationTree = {
  projects: [
    { id: PROJECT, name: 'Backend', color: 'blue' },
    { id: OTHER, name: 'Website', color: 'green' },
  ],
  moreProjects: true,
  environments: [
    { id: DEV, name: 'Development', color: 'green', isProtected: false },
    { id: PROD, name: 'Production', color: 'red', isProtected: true },
  ],
};

describe('ProjectTree', () => {
  it('lists the projects, and the environments of the project the reader is in', async () => {
    const load = vi.fn().mockResolvedValue(tree);
    render(
      <ProjectTree
        workspace={workspace}
        load={load}
        pathname={`/workspaces/${WS}/projects/${PROJECT}/environments/${PROD}/readiness`}
      />,
    );
    const projects = await screen.findByRole('list', { name: 'Projects in Acme' });
    expect(load).toHaveBeenCalledWith(WS, PROJECT);
    expect(within(projects).getByRole('link', { name: 'Website' })).toHaveAttribute(
      'href',
      `/workspaces/${WS}/projects/${OTHER}`,
    );
    expect(within(projects).getByRole('link', { name: 'Backend' })).not.toHaveAttribute(
      'aria-current',
    );
    const environments = within(projects).getByRole('list', { name: 'Environments of Backend' });
    const production = within(environments).getByRole('link', {
      name: /^Production\s*\(protected\)$/,
    });
    expect(production).toHaveAttribute('aria-current', 'location');
    expect(production).toHaveAttribute(
      'href',
      `/workspaces/${WS}/projects/${PROJECT}/environments/${PROD}`,
    );
    expect(within(environments).getByRole('link', { name: 'Development' })).not.toHaveAttribute(
      'aria-current',
    );
    expect(within(projects).getByRole('link', { name: 'All projects' })).toBeInTheDocument();
  });

  it('marks the project itself outside an environment and shows no environments elsewhere', async () => {
    const load = vi.fn().mockResolvedValue({ ...tree, moreProjects: false });
    const { rerender } = render(
      <ProjectTree
        workspace={workspace}
        load={load}
        pathname={`/workspaces/${WS}/projects/${PROJECT}/members`}
      />,
    );
    expect(await screen.findByRole('link', { name: 'Backend' })).toHaveAttribute(
      'aria-current',
      'location',
    );
    expect(screen.queryByRole('link', { name: 'All projects' })).toBeNull();

    load.mockResolvedValue({ ...tree, environments: [] });
    rerender(<ProjectTree workspace={workspace} load={load} pathname={`/workspaces/${WS}`} />);
    await waitFor(() => {
      expect(screen.queryByRole('list', { name: 'Environments of Backend' })).toBeNull();
    });
    expect(load).toHaveBeenLastCalledWith(WS, null);
  });

  it('shows nothing when the list cannot be read, and reads an unknown environment once more', async () => {
    const failing = vi.fn().mockResolvedValue(null);
    const { unmount } = render(
      <ProjectTree workspace={workspace} load={failing} pathname={`/workspaces/${WS}`} />,
    );
    await waitFor(() => {
      expect(failing).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('list')).toBeNull();
    unmount();

    const created = '0190f5a2-0000-7000-8000-0000000000ff';
    const load = vi.fn().mockResolvedValue(tree);
    render(
      <ProjectTree
        workspace={workspace}
        load={load}
        pathname={`/workspaces/${WS}/projects/${PROJECT}/environments/${created}`}
      />,
    );
    await screen.findByRole('list', { name: 'Environments of Backend' });
    await waitFor(() => {
      expect(load).toHaveBeenCalledTimes(2);
    });
    // Still unknown after the second read: it is not asked for again.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(load).toHaveBeenCalledTimes(2);
  });
});

const hits: WorkspaceSearch = {
  projects: [{ projectId: PROJECT, name: 'Payments' }],
  environments: [
    {
      environmentId: PROD,
      name: 'Production',
      projectId: PROJECT,
      projectName: 'Payments',
      isProtected: true,
    },
  ],
  secrets: [
    {
      secretId: SECRET,
      key: 'PAYMENT_API_KEY',
      environmentId: PROD,
      environmentName: 'Production',
      projectId: PROJECT,
      projectName: 'Payments',
      isProtected: true,
    },
  ],
};

describe('CommandPalette', () => {
  beforeEach(() => {
    push.mockClear();
  });

  const open = async (search = vi.fn<(w: string, q: string) => Promise<SearchResult>>()) => {
    search.mockResolvedValue({ ok: true, data: hits });
    const user = userEvent.setup();
    render(
      <CommandPalette
        workspaces={[workspace, { id: OTHER, name: 'Payroll' }]}
        workspaceId={WS}
        search={search}
      />,
    );
    await user.keyboard('{Control>}k{/Control}');
    const input = await screen.findByRole('combobox', { name: 'Search by name' });
    expect(input).toHaveFocus();
    return { user, input, search };
  };

  it('opens on Ctrl K, searches by name and opens what was chosen with the keyboard', async () => {
    const { user, input, search } = await open();
    await user.type(input, 'pay');
    const results = await screen.findByRole('listbox', { name: 'Results' });
    const variable = await within(results).findByRole('option', { name: /PAYMENT_API_KEY/ });
    expect(search).toHaveBeenLastCalledWith(WS, 'pay');
    expect(variable).toHaveTextContent('Payments, Production');
    expect(variable).toHaveTextContent('(protected)');
    expect(
      within(results)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual([
      'Payroll',
      'Payments',
      'Production(protected)Payments',
      'PAYMENT_API_KEY(protected)Payments, Production',
    ]);
    expect(screen.getByRole('status')).toHaveTextContent('4 results.');

    expect(within(results).getByRole('option', { name: 'Payroll' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await user.keyboard('{ArrowUp}');
    expect(variable).toHaveAttribute('aria-selected', 'true');
    expect(input).toHaveAttribute('aria-activedescendant', variable.id);
    await user.keyboard('{Enter}');
    expect(push).toHaveBeenCalledWith(
      `/workspaces/${WS}/projects/${PROJECT}/environments/${PROD}?q=PAYMENT_API_KEY`,
    );
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('does not ask the server for a single letter, and still finds workspaces', async () => {
    const { user, input, search } = await open();
    await user.type(input, 'p');
    expect(await screen.findByRole('option', { name: 'Payroll' })).toBeInTheDocument();
    expect(screen.getByText(/Type 2 letters or more/)).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(search).not.toHaveBeenCalled();
  });

  it('says so when the search is refused, and closes on Escape', async () => {
    const search = vi.fn<(w: string, q: string) => Promise<SearchResult>>();
    const { user, input } = await open(search);
    search.mockResolvedValue({ ok: false, message: 'Too many searches. Wait a minute.' });
    await user.type(input, 'zz');
    expect(await screen.findByText('Too many searches. Wait a minute.')).toBeInTheDocument();
    expect(screen.queryByRole('option')).toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(push).not.toHaveBeenCalled();
  });
});
