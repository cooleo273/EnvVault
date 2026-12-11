/**
 * Permission catalog shared by the API (authorization), the database (catalog
 * sync) and the web app (display). Keys are `resource:action`.
 *
 * Note the deliberate split between `secret:list` (see keys and metadata) and
 * `secret:read` (decrypt values): listing a project's variables must never
 * imply the ability to read their values.
 */
export const PERMISSIONS = {
  'workspace:read': 'View workspace details',
  'workspace:update': 'Update workspace settings',
  'workspace:archive': 'Archive and restore the workspace',
  'workspace:delete': 'Delete the workspace',
  'workspace:transfer': 'Transfer workspace ownership',
  'member:read': 'View workspace members',
  'member:invite': 'Invite new members',
  'member:manage': 'Change member roles and remove members',
  'role:manage': 'Create and edit custom roles',
  'project:read': 'View projects and their metadata',
  'project:create': 'Create projects',
  'project:update': 'Update project settings',
  'project:archive': 'Archive and restore projects',
  'project:delete': 'Delete projects',
  'project_member:read': 'View who has access to a project',
  'project_member:manage': 'Add and remove project members and change their project roles',
  'environment:read': 'View environment metadata (never secret values)',
  'environment:create': 'Create environments',
  'environment:update': 'Update environment metadata (name, description, type, order)',
  'environment:delete': 'Delete environments',
  'environment:protect': 'Protect environments and change protected-environment settings',
  'environment:deploy': 'Deploy with machine credentials (future phase)',
  'secret:list': 'List secret keys and metadata (not values)',
  'secret:read': 'Decrypt and read secret values',
  'secret:write': 'Create and update secret values',
  'secret:delete': 'Delete secrets',
  'secret:rollback': 'Restore a previous secret version',
  'secret:export': 'Export decrypted values in bulk (download as a file)',
  'secret:runtime': 'Load decrypted values into a local process (envvault run); never a file',
  'secret:share':
    'Share one secret value with a named person or through an expiring link (also needs secret:read)',
  'service_identity:read':
    'View machine identities, their credentials (never the tokens) and grants',
  'service_identity:manage':
    'Create, disable and retire machine identities, and issue, rotate and revoke their credentials',
  'access_policy:manage': 'Grant and revoke environment-scoped access',
  'change_request:create': 'Propose changes to protected environments',
  'change_request:review': 'Approve or reject change requests',
  'change_request:apply': 'Apply approved change requests',
  'audit:read': 'View the audit log',
  'integration:read': 'View integrations',
  'integration:manage': 'Configure integrations and sync jobs',
  'rotation_policy:manage': 'Configure secret rotation policies',
  'secret:rotate':
    'Replace a credential through a rotation (the replacement is created or supplied, never shown)',
  'security_alert:manage':
    'Acknowledge, assign and resolve security alerts and tune detection rules',
  'workspace_key:read':
    'View which key provider protects the workspace, its health and migration progress (never a credential)',
  'workspace_key:manage':
    'Propose and approve changes to the key that protects the workspace, including a customer managed key',
} as const;

export type PermissionKey = keyof typeof PERMISSIONS;

export const PERMISSION_KEYS = Object.keys(PERMISSIONS) as PermissionKey[];

/**
 * Permissions that expose secret values or can cause irreversible or
 * privilege-escalating changes. UIs highlight these when they are granted.
 */
export const SENSITIVE_PERMISSIONS: ReadonlySet<PermissionKey> = new Set<PermissionKey>([
  'workspace:delete',
  'workspace:transfer',
  'member:manage',
  'role:manage',
  'project:delete',
  'project_member:manage',
  'environment:delete',
  'environment:protect',
  'environment:deploy',
  'secret:read',
  'secret:write',
  'secret:delete',
  'secret:rollback',
  'secret:export',
  'secret:runtime',
  'secret:share',
  'secret:rotate',
  'service_identity:manage',
  'access_policy:manage',
  'change_request:apply',
  'integration:manage',
  'workspace_key:manage',
]);

export function isPermissionKey(value: string): value is PermissionKey {
  return Object.hasOwn(PERMISSIONS, value);
}

export function isSensitivePermission(key: PermissionKey): boolean {
  return SENSITIVE_PERMISSIONS.has(key);
}
