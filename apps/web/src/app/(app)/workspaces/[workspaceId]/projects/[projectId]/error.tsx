'use client';

import { RouteError, type RouteErrorProps } from '@/components/feedback/route-error';

export default function ProjectError(props: Omit<RouteErrorProps, 'title'>) {
  return <RouteError {...props} title="This project page failed to load" />;
}
