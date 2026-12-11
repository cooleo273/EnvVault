'use client';

import { RouteError, type RouteErrorProps } from '@/components/feedback/route-error';

export default function AuthError(props: Omit<RouteErrorProps, 'title'>) {
  return <RouteError {...props} title="This page failed to load" />;
}
