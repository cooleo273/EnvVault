'use client';

import { RouteError, type RouteErrorProps } from '@/components/feedback/route-error';

export default function WorkspaceError(props: Omit<RouteErrorProps, 'title'>) {
  return <RouteError {...props} title="This workspace page failed to load" />;
}
