import {
  Bell,
  FolderGit2,
  LayoutDashboard,
  type LucideIcon,
  Settings,
  Share2,
  Users,
  Building2,
} from 'lucide-react';

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
}

export interface NavGroup {
  /** Undefined for the first group, which needs no heading. */
  label?: string;
  items: readonly NavItem[];
}

export const NAV_GROUPS: readonly NavGroup[] = [
  {
    items: [
      { href: '/dashboard', label: 'Overview', icon: LayoutDashboard },
      { href: '/workspaces', label: 'Workspaces', icon: Building2 },
      { href: '/projects', label: 'Projects', icon: FolderGit2 },
      { href: '/members', label: 'Team Members', icon: Users },
    ],
  },
  {
    label: 'For you',
    items: [
      { href: '/notifications', label: 'Notifications', icon: Bell },
      { href: '/shares', label: 'Shared with me', icon: Share2 },
    ],
  },
];

export const PRIMARY_NAV: readonly NavItem[] = NAV_GROUPS.flatMap((group) => group.items);

export const SECONDARY_NAV: readonly NavItem[] = [
  { href: '/settings', label: 'Settings', icon: Settings },
];

export function isActivePath(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

/**
 * The single navigation entry to highlight. Workspace-scoped sections map to
 * their shortcut entries: `/workspaces/<id>/projects/...` is "Projects" and
 * `/workspaces/<id>/members` is "Team Members", not "Workspaces".
 */
export function activeNavHref(pathname: string): string | undefined {
  const section = /^\/workspaces\/[^/]+\/(projects|members)(?:\/|$)/.exec(pathname)?.[1];
  if (section) return `/${section}`;
  return [...PRIMARY_NAV, ...SECONDARY_NAV].find((item) => isActivePath(pathname, item.href))?.href;
}
