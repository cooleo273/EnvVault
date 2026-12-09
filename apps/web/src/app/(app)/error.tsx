'use client';

import { RouteError, type RouteErrorProps } from '@/components/feedback/route-error';

export default function AppError(props: Omit<RouteErrorProps, 'title'>) {
  return <RouteError {...props} title="This page failed to load" />;
}
