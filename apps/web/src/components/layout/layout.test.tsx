import { act, render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useTableDensity } from '@/components/preferences/use-table-density';
import { Button } from '@/components/ui/button';
import { PRIMARY_NAV, SECONDARY_NAV } from '@/config/navigation';
import { AppSidebar } from './app-sidebar';
import { UserMenu } from './header-menus';
import { PageHeader } from './page-header';
import { SidebarToggle } from './sidebar-toggle';
import { WorkspaceSwitcher } from './workspace-switcher';

const pathname = vi.hoisted(() => ({ current: '/projects' }));
vi.mock('next/navigation', () => ({ usePathname: () => pathname.current }));

describe('AppSidebar', () => {
  beforeEach(() => {
    pathname.current = '/projects';
  });

  it('renders every navigation item in a labelled landmark', () => {
    render(<AppSidebar />);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    for (const item of [...PRIMARY_NAV, ...SECONDARY_NAV]) {
      expect(within(nav).getByRole('link', { name: new RegExp(item.label) })).toHaveAttribute(
        'href',
        item.href,
      );
    }
  });

  it('marks the current section, including nested routes', () => {
    pathname.current = '/projects/checkout-api/environments';
    render(<AppSidebar />);
    expect(screen.getByRole('link', { name: /Projects/ })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: /Workspaces/ })).not.toHaveAttribute('aria-current');
  });

  it('links only to pages that exist', () => {
    render(<AppSidebar />);
    expect(screen.queryByRole('link', { name: /Audit Logs/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /Integrations/ })).toBeNull();
    expect(screen.queryByText('Preview')).toBeNull();
  });
});

describe('collapsing the sidebar', () => {
  beforeEach(() => {
    delete document.documentElement.dataset.sidebar;
    delete document.documentElement.dataset.sidebarProjects;
  });

  it('collapses and expands, remembers the choice and keeps every link named', async () => {
    const user = userEvent.setup();
    render(
      <>
        <SidebarToggle />
        <AppSidebar />
      </>,
    );
    const toggle = screen.getByRole('button', { name: 'Sidebar' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(document.documentElement).toHaveAttribute('data-sidebar', 'collapsed');
    expect(window.localStorage.getItem('envvault:sidebar')).toBe('collapsed');
    expect(screen.getByRole('link', { name: 'Overview' })).toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(document.documentElement).not.toHaveAttribute('data-sidebar');
    expect(window.localStorage.getItem('envvault:sidebar')).toBeNull();
  });

  it('answers to the shortcut only where the sidebar is fixed', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    render(<SidebarToggle />);
    const toggle = screen.getByRole('button', { name: 'Sidebar' });
    await user.keyboard('{Control>}b{/Control}');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    await user.keyboard('{Control>}b{/Control}');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    vi.unstubAllGlobals();
  });

  it('folds the project list on its own', async () => {
    const user = userEvent.setup();
    render(
      <AppSidebar
        workspaces={[{ id: 'w1', name: 'Acme' }]}
        activeWorkspaceId="w1"
        loadNavigation={vi.fn().mockResolvedValue({
          projects: [{ id: 'p1', name: 'Backend', color: 'blue' }],
          moreProjects: false,
          environments: [],
        })}
      />,
    );
    const list = await screen.findByRole('list', { name: 'Projects in Acme' });
    expect(list.closest('[inert]')).toBeNull();
    const fold = screen.getByRole('button', { name: 'Project list of Acme' });
    await user.click(fold);
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    expect(list.closest('[inert]')).not.toBeNull();
    expect(window.localStorage.getItem('envvault:sidebar-projects')).toBe('collapsed');
  });
});

describe('PageHeader', () => {
  it('renders breadcrumbs, a single h1 and actions', () => {
    render(
      <PageHeader
        title="Projects"
        description="Applications in this workspace."
        breadcrumbs={[{ label: 'Overview', href: '/dashboard' }, { label: 'Projects' }]}
        actions={<Button>New project</Button>}
      />,
    );
    const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(breadcrumb).getByRole('link', { name: 'Overview' })).toHaveAttribute(
      'href',
      '/dashboard',
    );
    expect(within(breadcrumb).getByText('Projects')).toHaveAttribute('aria-current', 'page');
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'New project' })).toBeInTheDocument();
  });
});

describe('WorkspaceSwitcher', () => {
  it('states clearly when the user has no workspaces and offers creation', async () => {
    const user = userEvent.setup();
    render(<WorkspaceSwitcher />);
    await user.click(screen.getByRole('button', { name: 'No workspace, switch workspace' }));
    expect(await screen.findByText(/don’t belong to any workspace yet/)).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Create workspace/ })).toHaveAttribute(
      'href',
      '/workspaces/new',
    );
  });

  it('never claims "No workspace" when the list failed to load or while inside one', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<WorkspaceSwitcher unavailable currentWorkspaceId="w1" />);
    await user.click(screen.getByRole('button', { name: 'Workspaces, switch workspace' }));
    expect(await screen.findByText(/could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByText(/don’t belong to any workspace/)).not.toBeInTheDocument();
    unmount();

    render(<WorkspaceSwitcher workspaces={[]} currentWorkspaceId="w-archived" />);
    expect(
      screen.getByRole('button', { name: 'Workspaces, switch workspace' }),
    ).toBeInTheDocument();
  });

  it('lists provided workspaces and reports selection', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <WorkspaceSwitcher
        workspaces={[
          { id: 'w1', name: 'Acme' },
          { id: 'w2', name: 'Globex' },
        ]}
        currentWorkspaceId="w1"
        onSelect={onSelect}
      />,
    );
    await user.click(screen.getByRole('button', { name: /^Acme.*, switch workspace$/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'Globex' }));
    expect(onSelect).toHaveBeenCalledWith('w2');
  });
});

describe('useTableDensity', () => {
  it('persists the preference and ignores invalid stored values', () => {
    window.localStorage.setItem('envvault:table-density', 'gigantic');
    const { result } = renderHook(() => useTableDensity());
    expect(result.current[0]).toBe('default');

    act(() => {
      result.current[1]('compact');
    });
    expect(result.current[0]).toBe('compact');
    expect(window.localStorage.getItem('envvault:table-density')).toBe('compact');
  });
});

describe('UserMenu', () => {
  it('shows the signed-in identity and submits the sign-out action', async () => {
    const user = userEvent.setup();
    const signOutAction = vi.fn(() => Promise.resolve());
    render(
      <UserMenu
        user={{ name: 'Dev User', email: 'dev@example.test' }}
        signOutAction={signOutAction}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Account menu for Dev User' }));
    expect(await screen.findByText('dev@example.test')).toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: /Sign out/ }));
    await vi.waitFor(() => {
      expect(signOutAction).toHaveBeenCalledOnce();
    });
  });
});
