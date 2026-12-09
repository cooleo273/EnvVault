import { SecurityNav } from '@/features/lifecycle/security-nav';
import { getWorkspace } from '@/lib/workspaces/server';

/** Frame of the Security section. Each tab is listed only for people who may open it. */
export default async function SecurityLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ workspaceId: string }>;
}) {
  const { workspaceId } = await params;
  const workspace = await getWorkspace(workspaceId);
  const base = `/workspaces/${workspace.id}/security`;
  return (
    <div className="flex flex-col gap-4">
      <SecurityNav
        items={[
          { href: `${base}/lifecycle`, label: 'Secret Lifecycle' },
          ...(workspace.permissions.includes('audit:read')
            ? [{ href: `${base}/monitoring`, label: 'Security Monitoring' }]
            : []),
          ...(workspace.permissions.includes('workspace_key:read')
            ? [{ href: `${base}/encryption`, label: 'Encryption' }]
            : []),
        ]}
      />
      {children}
    </div>
  );
}
