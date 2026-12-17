'use client';

import { useSyncExternalStore } from 'react';

const noSubscription = () => () => undefined;

/** A shortcut written with the modifier key the reader's keyboard has; unknown until the page is in a browser. */
export function useShortcutLabel(key: string): string {
  const mac = useSyncExternalStore(
    noSubscription,
    () => /Mac|iPhone|iPad/.test(navigator.userAgent),
    () => false,
  );
  return mac ? `⌘${key}` : `Ctrl ${key}`;
}
