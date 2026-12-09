'use client';

import { RouteError, type RouteErrorProps } from '@/components/feedback/route-error';

export default function EnvironmentError(props: Omit<RouteErrorProps, 'title'>) {
  return <RouteError {...props} title="This environment page failed to load" />;
}
