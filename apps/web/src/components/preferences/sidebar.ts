'use client';

import { useCallback, useSyncExternalStore } from 'react';

const PREFERENCES = {
  /** The whole sidebar, reduced to its icons. */
  sidebar: 'envvault:sidebar',
  /** The project list below "Projects". */
  sidebarProjects: 'envvault:sidebar-projects',
} as const;
type Preference = keyof typeof PREFERENCES;

const COLLAPSED = 'collapsed';
const CHANGE_EVENT = 'envvault:sidebar-change';

function subscribe(onChange: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

/**
 * Whether part of the sidebar is collapsed, remembered per browser. The state
 * lives in a data attribute on <html>, where SidebarScript puts the stored value
 * before the first paint, so a reload never shows the wrong width.
 */
export function useCollapsed(preference: Preference): [boolean, () => void] {
  const collapsed = useSyncExternalStore(
    subscribe,
    () => document.documentElement.dataset[preference] === COLLAPSED,
    () => false,
  );
  const toggle = useCallback(() => {
    const { dataset } = document.documentElement;
    const next = dataset[preference] !== COLLAPSED;
    if (next) dataset[preference] = COLLAPSED;
    else Reflect.deleteProperty(dataset, preference);
    try {
      if (next) window.localStorage.setItem(PREFERENCES[preference], COLLAPSED);
      else window.localStorage.removeItem(PREFERENCES[preference]);
    } catch {
      // Storage can be unavailable: the choice then lasts until the next load.
    }
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }, [preference]);
  return [collapsed, toggle];
}
