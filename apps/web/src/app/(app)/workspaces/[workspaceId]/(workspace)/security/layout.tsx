import { SecurityNav } from '@/features/lifecycle/security-nav';
import { getWorkspace } from '@/lib/workspaces/server';

/** Frame of the Security section. Monitoring is listed only for readers of the audit log. */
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
        ]}
      />
      {children}
    </div>
  );
}
