'use client';

import { RouteError, type RouteErrorProps } from '@/components/feedback/route-error';

export default function MarketingError(props: Omit<RouteErrorProps, 'title'>) {
  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-16 sm:px-6">
      <RouteError {...props} title="This page failed to load" />
    </div>
  );
}
