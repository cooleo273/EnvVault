'use client';

import { RouteError, type RouteErrorProps } from '@/components/feedback/route-error';
import './globals.css';

/** Replaces the root layout when it fails, so it brings its own document. */
export default function GlobalError(props: Omit<RouteErrorProps, 'title'>) {
  return (
    <html lang="en">
      <body>
        <main className="mx-auto flex min-h-dvh w-full max-w-lg flex-col justify-center px-4">
          <RouteError {...props} title="EnvVault failed to load" />
        </main>
      </body>
    </html>
  );
}
