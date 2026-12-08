import { redirect } from 'next/navigation';

export default async function SecurityPage({
  params,
}: {
  params: Promise<{ workspaceId: string }>;
}) {
  const { workspaceId } = await params;
  redirect(`/workspaces/${workspaceId}/security/lifecycle`);
}
