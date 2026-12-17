'use client';

import { ChevronRight } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Logo } from '@/components/brand/logo';
import { useCollapsed } from '@/components/preferences/sidebar';
import { Tooltip } from '@/components/ui/tooltip';
import { activeNavHref, NAV_GROUPS, type NavItem, SECONDARY_NAV } from '@/config/navigation';
import { ProjectTree } from '@/features/navigation/project-tree';
import type { LoadNavigation } from '@/features/navigation/types';
import { cn } from '@/lib/utils';
import { workspaceIdFromPath } from '@/lib/workspaces/landing';

function NavLink({
  item,
  pathname,
  iconsOnly,
  onNavigate,
  className,
}: {
  item: NavItem;
  pathname: string;
  iconsOnly: boolean;
  onNavigate?: (() => void) | undefined;
  className?: string;
}) {
  const active = activeNavHref(pathname) === item.href;
  const Icon = item.icon;
  return (
    <Tooltip label={item.label} disabled={!iconsOnly}>
      <Link
        href={item.href}
        aria-current={active ? 'page' : undefined}
        {...(onNavigate ? { onClick: onNavigate } : {})}
        className={cn(
          'group/link focus-ring flex h-control-sm items-center gap-2.5 overflow-hidden rounded-md border px-[calc(--spacing(2)-1px)] text-sm transition-colors',
          active
            ? 'border-border bg-surface font-medium text-foreground shadow-xs'
            : 'border-transparent text-muted-foreground hover:bg-accent hover:text-foreground',
          className,
        )}
      >
        <Icon
          aria-hidden="true"
          className={cn(
            'size-4 shrink-0 transition-colors',
            active ? 'text-brand' : 'group-hover/link:text-foreground',
          )}
        />
        <span className="truncate transition-opacity duration-200 rail:opacity-0">
          {item.label}
        </span>
      </Link>
    </Tooltip>
  );
}

export interface AppSidebarProps {
  /** Called after navigating. Only the mobile drawer passes it, to close itself. */
  onNavigate?: () => void;
  workspaces?: readonly { id: string; name: string }[] | undefined;
  /** The remembered workspace; the one in the address wins. */
  activeWorkspaceId?: string | undefined;
  /** Server action that reads the projects and environments to list. */
  loadNavigation?: LoadNavigation | undefined;
  className?: string;
}

/**
 * Primary navigation. Rendered fixed on large screens, where it collapses to a
 * rail of icons, and inside the mobile drawer, where it never does. Below
 * "Projects" it shows where the reader is: the workspace's projects and the
 * environments of the project they are in.
 *
 * The `rail:` classes do the collapsing. Icons keep their place and only what is
 * beside them is cut off, so nothing jumps while the width changes.
 */
export function AppSidebar({
  onNavigate,
  workspaces,
  activeWorkspaceId,
  loadNavigation,
  className,
}: AppSidebarProps) {
  const pathname = usePathname();
  const [collapsed] = useCollapsed('sidebar');
  const [projectsCollapsed, toggleProjects] = useCollapsed('sidebarProjects');
  const iconsOnly = collapsed && !onNavigate;
  const workspaceId = workspaceIdFromPath(pathname) ?? activeWorkspaceId;
  const workspace = workspaces?.find((w) => w.id === workspaceId);

  function navItem(item: NavItem) {
    const link = { item, pathname, iconsOnly, onNavigate };
    if (item.href !== '/projects' || !workspace || !loadNavigation) {
      return (
        <li key={item.href}>
          <NavLink {...link} />
        </li>
      );
    }
    return (
      <li key={item.href} className="group/projects">
        <div className="relative">
          <NavLink {...link} className="pr-9 rail:pr-0" />
          {/* Shown only once there is a list to fold. */}
          <button
            type="button"
            aria-label={`Project list of ${workspace.name}`}
            aria-expanded={!projectsCollapsed}
            onClick={toggleProjects}
            className="focus-ring absolute top-1 right-1 hidden size-6 cursor-pointer place-items-center rounded-sm text-muted-foreground transition-colors group-has-data-project-tree/projects:grid hover:bg-accent hover:text-foreground rail:invisible"
          >
            <ChevronRight
              aria-hidden="true"
              className="size-3.5 rotate-90 transition-transform duration-200 in-data-[sidebar-projects=collapsed]:rotate-0"
            />
          </button>
        </div>
        <div
          inert={projectsCollapsed || iconsOnly}
          className="grid grid-rows-[1fr] transition-[grid-template-rows,opacity] duration-200 ease-out in-data-[sidebar-projects=collapsed]:grid-rows-[0fr] in-data-[sidebar-projects=collapsed]:opacity-0 rail:grid-rows-[0fr] rail:opacity-0"
        >
          {/* The negative margin leaves room for focus outlines inside the clipped area. */}
          <div className="-mr-1 min-h-0 overflow-hidden pr-1">
            <div className="py-1">
              <ProjectTree
                workspace={workspace}
                pathname={pathname}
                load={loadNavigation}
                onNavigate={onNavigate}
              />
            </div>
          </div>
        </div>
      </li>
    );
  }

  return (
    <div className={cn('flex h-full flex-col overflow-hidden bg-surface-muted', className)}>
      <div className="flex h-header shrink-0 items-center px-4">
        <Link
          href="/dashboard"
          {...(onNavigate ? { onClick: onNavigate } : {})}
          className="focus-ring w-24.5 overflow-hidden rounded-md transition-[width] duration-200 ease-out rail:w-6"
        >
          <Logo className="h-7" />
        </Link>
      </div>
      <nav
        aria-label="Main"
        className="flex flex-1 flex-col gap-4 overflow-x-hidden overflow-y-auto p-3 pt-2 rail:[scrollbar-width:none]"
      >
        {NAV_GROUPS.map((group) => (
          <div key={group.label ?? 'main'}>
            {group.label ? (
              <p className="relative flex h-7 items-center px-2 text-xs font-medium text-muted-foreground">
                <span className="truncate transition-opacity duration-200 rail:opacity-0">
                  {group.label}
                </span>
                <span
                  aria-hidden="true"
                  className="absolute inset-x-2 top-1/2 h-px bg-border-strong opacity-0 transition-opacity duration-200 rail:opacity-100"
                />
              </p>
            ) : null}
            <ul aria-label={group.label} className="flex flex-col gap-0.5">
              {group.items.map(navItem)}
            </ul>
          </div>
        ))}
        <ul className="mt-auto flex flex-col gap-0.5">{SECONDARY_NAV.map(navItem)}</ul>
      </nav>
    </div>
  );
}
