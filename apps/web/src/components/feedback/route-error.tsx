'use client';

import { ErrorState } from './states';

export interface RouteErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
  /** What failed, in the page's own words: "This project failed to load". */
  title?: string;
}

/**
 * Body of every `error.tsx`. Each layout that draws a header has one, so a failure
 * below it replaces that section and leaves the navigation around it in place.
 * The error's message is never shown: it can carry internals. The digest is the
 * reference support can look up.
 */
export function RouteError({ error, reset, title = 'This page failed to load' }: RouteErrorProps) {
  return (
    <div className="rounded-lg border bg-surface">
      <ErrorState
        title={title}
        description="An unexpected error occurred. You can try again; if it keeps happening, contact support with the reference below."
        onRetry={reset}
        {...(error.digest ? { requestId: error.digest } : {})}
      />
    </div>
  );
}
