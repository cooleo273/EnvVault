'use client';

import { PanelLeft } from 'lucide-react';
import { useEffect } from 'react';
import { useCollapsed } from '@/components/preferences/sidebar';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/primitives';
import { Tooltip } from '@/components/ui/tooltip';
import { useShortcutLabel } from '@/lib/use-shortcut-label';

/** Collapses the fixed sidebar to its icons and back, on click and on Ctrl or Cmd B. */
export function SidebarToggle() {
  const [collapsed, toggle] = useCollapsed('sidebar');
  const shortcut = useShortcutLabel('B');

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
      if (event.repeat || event.key.toLowerCase() !== 'b') return;
      // Below `lg` the sidebar is a drawer, so there is nothing to collapse.
      if (!window.matchMedia('(min-width: 64rem)').matches) return;
      event.preventDefault();
      toggle();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [toggle]);

  return (
    <Tooltip
      side="bottom"
      label={
        <>
          {collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          <Kbd>{shortcut}</Kbd>
        </>
      }
    >
      <Button
        variant="ghost"
        size="icon-sm"
        className="hidden lg:inline-flex"
        aria-label="Sidebar"
        aria-expanded={!collapsed}
        aria-controls="app-sidebar"
        aria-keyshortcuts="Control+B Meta+B"
        onClick={toggle}
      >
        <PanelLeft aria-hidden="true" />
      </Button>
    </Tooltip>
  );
}
