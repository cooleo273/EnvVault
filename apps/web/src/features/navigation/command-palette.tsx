'use client';

import { SEARCH_LIMITS } from '@envvault/shared';
import { Building2, FolderGit2, KeyRound, Layers, SearchIcon, ShieldCheck } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ResponsiveModal } from '@/components/feedback/responsive-modal';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';
import type { SearchResult, SearchWorkspace } from './types';

const DEBOUNCE_MS = 200;
const GROUPS = ['Workspaces', 'Projects', 'Environments', 'Variables'] as const;
type Group = (typeof GROUPS)[number];

const GROUP_ICONS = {
  Workspaces: Building2,
  Projects: FolderGit2,
  Environments: Layers,
  Variables: KeyRound,
} as const;

interface Item {
  key: string;
  group: Group;
  label: string;
  /** Where it lives, such as "Backend, Production". */
  place?: string;
  href: string;
  isProtected?: boolean;
}

const noSubscription = () => () => undefined;

/** The modifier key the reader's keyboard has; unknown until the page is in a browser. */
function useShortcutLabel(): string {
  const mac = useSyncExternalStore(
    noSubscription,
    () => /Mac|iPhone|iPad/.test(navigator.userAgent),
    () => false,
  );
  return mac ? '⌘K' : 'Ctrl K';
}

export interface CommandPaletteProps {
  workspaces: readonly { id: string; name: string }[];
  /** The workspace projects, environments and variables are searched in. */
  workspaceId?: string | undefined;
  search?: SearchWorkspace | undefined;
}

/**
 * Jump to a workspace, project, environment or variable by name, on Ctrl or
 * Cmd K. It lists names the reader may already see and opens the page they
 * live on. It never asks for, receives or shows a value.
 */
export function CommandPalette({ workspaces, workspaceId, search }: CommandPaletteProps) {
  const router = useRouter();
  const listId = useId();
  const shortcut = useShortcutLabel();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [found, setFound] = useState<{ query: string; result: SearchResult } | null>(null);
  const latest = useRef(0);

  const text = query.trim();
  const searchable = workspaceId !== undefined && search !== undefined;
  const longEnough = text.length >= SEARCH_LIMITS.minQuery;
  const current = found?.query === text ? found.result : null;
  const workspace = workspaces.find((w) => w.id === workspaceId);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setOpen((value) => !value);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  useEffect(() => {
    if (!open || !searchable || !longEnough) return;
    const request = (latest.current += 1);
    const timer = setTimeout(() => {
      void search(workspaceId, text).then((result) => {
        // An answer to an earlier query must not replace a later one.
        if (request === latest.current) setFound({ query: text, result });
      });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [open, searchable, longEnough, search, workspaceId, text]);

  const items = useMemo<Item[]>(() => {
    if (text === '') return [];
    const lower = text.toLowerCase();
    const list: Item[] = workspaces
      .filter((w) => w.name.toLowerCase().includes(lower))
      .slice(0, 5)
      .map((w) => ({
        key: `w-${w.id}`,
        group: 'Workspaces',
        label: w.name,
        href: `/workspaces/${w.id}`,
      }));
    if (!current?.ok || workspaceId === undefined) return list;
    const base = `/workspaces/${workspaceId}/projects`;
    for (const p of current.data.projects) {
      list.push({
        key: `p-${p.projectId}`,
        group: 'Projects',
        label: p.name,
        href: `${base}/${p.projectId}`,
      });
    }
    for (const e of current.data.environments) {
      list.push({
        key: `e-${e.environmentId}`,
        group: 'Environments',
        label: e.name,
        place: e.projectName,
        href: `${base}/${e.projectId}/environments/${e.environmentId}`,
        isProtected: e.isProtected,
      });
    }
    for (const s of current.data.secrets) {
      list.push({
        key: `s-${s.secretId}`,
        group: 'Variables',
        label: s.key,
        place: `${s.projectName}, ${s.environmentName}`,
        // The variables page filtered to this name; the value stays behind its own reveal.
        href: `${base}/${s.projectId}/environments/${s.environmentId}?q=${encodeURIComponent(s.key)}`,
        isProtected: s.isProtected,
      });
    }
    return list;
  }, [text, workspaces, current, workspaceId]);

  const selected = Math.min(active, Math.max(0, items.length - 1));
  const waiting = searchable && longEnough && current === null;

  function close() {
    setOpen(false);
    setQuery('');
    setActive(0);
    setFound(null);
  }

  function go(item: Item | undefined) {
    if (!item) return;
    close();
    router.push(item.href);
  }

  let status: string;
  if (text === '') status = '';
  else if (current && !current.ok) status = current.message;
  else if (waiting) status = 'Searching…';
  else if (items.length === 0) status = 'No matches.';
  else status = `${String(items.length)} ${items.length === 1 ? 'result' : 'results'}.`;

  return (
    <ResponsiveModal
      open={open}
      onOpenChange={(next) => {
        if (next) setOpen(true);
        else close();
      }}
      title="Search"
      description={
        workspace
          ? `Jump to a workspace, or to a project, environment or variable in ${workspace.name}. Names only.`
          : 'Jump to a workspace by name.'
      }
      trigger={
        <Button
          variant="outline"
          size="sm"
          aria-keyshortcuts="Control+K Meta+K"
          className="w-9 justify-start px-0 text-muted-foreground sm:w-64 sm:px-2.5"
        >
          <SearchIcon aria-hidden="true" className="mx-auto sm:mx-0" />
          <span className="hidden sm:inline">Search…</span>
          <span className="sr-only sm:hidden">Search</span>
          <Kbd className="ml-auto hidden sm:inline-flex">{shortcut}</Kbd>
        </Button>
      }
    >
      <div className="flex flex-col gap-2">
        <div className="relative">
          <SearchIcon
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <input
            type="text"
            role="combobox"
            aria-label="Search by name"
            aria-autocomplete="list"
            aria-expanded={items.length > 0}
            aria-controls={listId}
            aria-activedescendant={items[selected] ? `${listId}-${String(selected)}` : undefined}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            autoFocus
            maxLength={SEARCH_LIMITS.maxQuery}
            value={query}
            placeholder="Type a name"
            className="focus-ring h-control-lg w-full rounded-md border border-input bg-surface pr-3 pl-8 text-sm"
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown' && items.length > 0) {
                event.preventDefault();
                setActive((selected + 1) % items.length);
              } else if (event.key === 'ArrowUp' && items.length > 0) {
                event.preventDefault();
                setActive((selected - 1 + items.length) % items.length);
              } else if (event.key === 'Home' && items.length > 0) {
                event.preventDefault();
                setActive(0);
              } else if (event.key === 'End' && items.length > 0) {
                event.preventDefault();
                setActive(items.length - 1);
              } else if (event.key === 'Enter') {
                event.preventDefault();
                go(items[selected]);
              }
            }}
          />
        </div>
        <p role="status" aria-live="polite" className="min-h-4 text-xs text-muted-foreground">
          {status}
        </p>
        <div id={listId} role="listbox" aria-label="Results" className="flex flex-col gap-2">
          {GROUPS.map((group) => {
            const Icon = GROUP_ICONS[group];
            const members = items.flatMap((item, index) =>
              item.group === group ? [{ item, index }] : [],
            );
            if (members.length === 0) return null;
            return (
              <div key={group} role="group" aria-labelledby={`${listId}-${group}`}>
                <p
                  id={`${listId}-${group}`}
                  className="px-2 pb-1 text-xs font-medium text-muted-foreground"
                >
                  {group}
                </p>
                {members.map(({ item, index }) => (
                  <div
                    key={item.key}
                    id={`${listId}-${String(index)}`}
                    role="option"
                    aria-selected={index === selected}
                    className={cn(
                      'flex min-h-control cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm',
                      index === selected && 'bg-accent',
                    )}
                    onMouseMove={() => {
                      if (index !== selected) setActive(index);
                    }}
                    onClick={() => {
                      go(item);
                    }}
                  >
                    <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                    <span
                      className={cn(
                        'min-w-0 truncate',
                        group === 'Variables' && 'font-mono font-medium',
                      )}
                    >
                      {item.label}
                    </span>
                    {item.isProtected ? (
                      <>
                        <ShieldCheck
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-protected"
                        />
                        <span className="sr-only">(protected)</span>
                      </>
                    ) : null}
                    {item.place ? (
                      <span className="ml-auto max-w-[45%] shrink-0 truncate text-xs text-muted-foreground">
                        {item.place}
                      </span>
                    ) : null}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
        {text !== '' && searchable && !longEnough ? (
          <p className="text-xs text-muted-foreground">
            Type {SEARCH_LIMITS.minQuery} letters or more to search projects, environments and
            variables.
          </p>
        ) : null}
      </div>
    </ResponsiveModal>
  );
}
