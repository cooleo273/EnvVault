import { LockIcon, ShieldOff } from 'lucide-react';
import { useId } from 'react';
import type * as React from 'react';
import { EmptyState } from '@/components/feedback/states';

export function Section({
  title,
  level = 3,
  actions,
  children,
}: {
  title: string;
  /** Heading level, so a section nested under an environment page keeps the outline in order. */
  level?: 3 | 4;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  const id = useId();
  const Heading = level === 4 ? 'h4' : 'h3';
  return (
    <section aria-labelledby={id} className="rounded-lg border bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5">
        <Heading id={id} className="text-sm font-semibold">
          {title}
        </Heading>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      <div className="px-4 py-3">{children}</div>
    </section>
  );
}

export function ProtectedMark() {
  return (
    <>
      <LockIcon aria-hidden="true" className="size-3 shrink-0 text-warning" />
      <span className="sr-only">, protected</span>
    </>
  );
}

/** Shown in place of a page the API refused with 403. Says nothing about what the page holds. */
export function AccessDenied({ what }: { what: string }) {
  return (
    <div className="rounded-lg border bg-surface" data-testid="access-denied">
      <EmptyState
        icon={ShieldOff}
        title="You do not have access to this page"
        description={`${what} Ask a workspace owner or admin if you need it.`}
      />
    </div>
  );
}
