'use client';

import { useSyncExternalStore } from 'react';

const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
const absolute = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });
const MINUTE = 60_000;
const CLOCK_SKEW_MINUTES = 2;

export function ago(iso: string, now: number): string {
  const minutes = Math.round((new Date(iso).getTime() - now) / MINUTE);
  // A save stamped by the server a moment ahead of this clock is not in the future.
  if (minutes > 0 && minutes <= CLOCK_SKEW_MINUTES) return 'just now';
  if (Math.abs(minutes) < 60) return relative.format(minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return relative.format(hours, 'hour');
  return relative.format(Math.round(hours / 24), 'day');
}

function everyMinute(onChange: () => void): () => void {
  const timer = setInterval(onChange, MINUTE);
  return () => {
    clearInterval(timer);
  };
}
const currentMinute = () => Math.floor(Date.now() / MINUTE);
const never = () => () => undefined;

export interface RelativeTimeProps {
  iso: string;
  /** Appended to the exact time in the tooltip, for example who made the change. */
  detail?: string;
  className?: string;
}

/**
 * "5 minutes ago", kept current while the page stays open.
 *
 * The server and the browser read the clock at different moments and in
 * different time zones, so their first renders can disagree. The text is allowed
 * to differ, and the exact time (which depends on the zone) is added only in the
 * browser.
 */
export function RelativeTime({ iso, detail, className }: RelativeTimeProps) {
  const minute = useSyncExternalStore(everyMinute, currentMinute, currentMinute);
  const inBrowser = useSyncExternalStore(
    never,
    () => true,
    () => false,
  );
  return (
    <time
      dateTime={iso}
      className={className}
      suppressHydrationWarning
      {...(inBrowser ? { title: `${absolute.format(new Date(iso))}${detail ?? ''}` } : {})}
    >
      {ago(iso, minute * MINUTE)}
    </time>
  );
}
