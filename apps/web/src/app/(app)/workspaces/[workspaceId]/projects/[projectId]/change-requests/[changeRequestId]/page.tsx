import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { z } from 'zod';
import { ChangeRequestComments } from '@/features/collaboration/change-request-comments';
import { ChangeRequestDetail } from '@/features/collaboration/change-request-detail';
import { changeRequestHref } from '@/features/collaboration/format';
import { rotationHref } from '@/features/lifecycle/format';
import { withApi } from '@/lib/api/server-api';
import { handleApiFailure } from '@/lib/workspaces/server';

export const metadata: Metadata = { title: 'Change request' };

export default async function ChangeRequestPage({
  params,
}: {
  params: Promise<{ workspaceId: string; projectId: string; changeRequestId: string }>;
}) {
  const { workspaceId, projectId, changeRequestId } = await params;
  if (!z.uuid().safeParse(changeRequestId).success) notFound();
  const [request, activity, comments] = await Promise.all([
    withApi((api) => api.changeRequest(workspaceId, projectId, changeRequestId)).catch(
      (error: unknown) =>
        handleApiFailure(error, changeRequestHref(workspaceId, projectId, changeRequestId)),
    ),
    withApi((api) => api.changeRequestActivity(workspaceId, projectId, changeRequestId)).catch(
      () => null,
    ),
    withApi((api) => api.changeRequestComments(workspaceId, projectId, changeRequestId)).catch(
      () => null,
    ),
  ]);

  const rotationLink = request.rotation
    ? {
        href: rotationHref(
          workspaceId,
          projectId,
          request.environment.id,
          request.rotation.rotationId,
        ),
        label: 'View the rotation',
      }
    : null;

  return (
    <div className="flex flex-col gap-5">
      <nav aria-label="Back" className="flex flex-wrap gap-x-4 text-sm">
        <Link
          href={`/workspaces/${workspaceId}/approvals`}
          className="focus-ring rounded-sm text-muted-foreground hover:text-foreground"
        >
          Approvals inbox
        </Link>
        <Link
          href={`/workspaces/${workspaceId}/projects/${projectId}/change-requests`}
          className="focus-ring rounded-sm text-muted-foreground hover:text-foreground"
        >
          All requests in {request.project.name}
        </Link>
      </nav>
      <ChangeRequestDetail
        workspaceId={workspaceId}
        request={request}
        activity={activity}
        {...(rotationLink ? { rotationLink } : {})}
      />
      <ChangeRequestComments
        workspaceId={workspaceId}
        projectId={projectId}
        changeRequestId={changeRequestId}
        list={comments}
      />
    </div>
  );
}
