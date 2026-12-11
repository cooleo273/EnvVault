import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { z } from 'zod';
import { rotationHref } from '@/features/lifecycle/format';
import { AccessDenied } from '@/features/lifecycle/parts';
import { RotationDetails } from '@/features/lifecycle/rotation-details';
import { isApiError, withApi } from '@/lib/api/server-api';
import { handleApiFailure } from '@/lib/workspaces/server';

export const metadata: Metadata = { title: 'Rotation' };

export default async function RotationPage({
  params,
}: {
  params: Promise<{
    workspaceId: string;
    projectId: string;
    environmentId: string;
    rotationId: string;
  }>;
}) {
  const { workspaceId, projectId, environmentId, rotationId } = await params;
  if (!z.uuid().safeParse(rotationId).success) notFound();
  const rotation = await withApi((api) =>
    api.rotation(workspaceId, projectId, environmentId, rotationId),
  ).catch((error: unknown) => {
    if (isApiError(error, 'FORBIDDEN')) return null;
    return handleApiFailure(error, rotationHref(workspaceId, projectId, environmentId, rotationId));
  });
  if (!rotation) return <AccessDenied what="This rotation is not available to you." />;
  return <RotationDetails workspaceId={workspaceId} rotation={rotation} />;
}
