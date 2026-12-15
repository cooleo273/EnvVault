'use client';

import { usePathname } from 'next/navigation';

const MAX_SHOWN = 48;

/** The address that was asked for, shortened so a long one cannot break the layout. */
export function MissingPath() {
  const pathname = usePathname();
  const shown = pathname.length > MAX_SHOWN ? `${pathname.slice(0, MAX_SHOWN)}…` : pathname;
  return <span className="break-all text-foreground">{shown}</span>;
}
