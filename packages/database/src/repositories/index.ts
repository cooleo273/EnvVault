import { AuditSealRepository } from './audit-seal.repository.js';
import { CliAuthRepository } from './cli-auth.repository.js';
import { MachineIdentityRepository } from './machine-identity.repository.js';
import { OidcTrustRepository } from './oidc-trust.repository.js';
import { IntegrationRepository } from './integration.repository.js';
import {
  AutomationRuleRepository,
  IntegrationApprovalRepository,
} from './automation.repository.js';
import { NotificationRepository } from './notification.repository.js';
import { SyncJobRepository } from './sync-job.repository.js';
import {
  ApprovalInboxRepository,
  ChangeRequestCommentRepository,
  ChangeRequestRepository,
  SecretShareRepository,
  TemporaryAccessRepository,
} from './collaboration.repository.js';
import { IdempotencyRepository } from './idempotency.repository.js';
import {
  LifecycleRepository,
  RotationRepository,
  SecurityAlertRepository,
} from './lifecycle.repository.js';
import { MaintenanceJobRepository, RetentionRepository } from './retention.repository.js';
import { KeyMaintenanceRepository } from './key-maintenance.repository.js';
import type { DbClient } from '../client.js';
import { AuditRepository } from './audit.repository.js';
import { AuthStateRepository } from './auth-state.repository.js';
import { InvitationRepository } from './invitation.repository.js';
import { MembershipRepository } from './membership.repository.js';
import { AccessPolicyRepository } from './access-policy.repository.js';
import { AccessRepository } from './access.repository.js';
import { ActivityRepository } from './activity.repository.js';
import { EnvironmentRepository } from './environment.repository.js';
import { ProjectMemberRepository } from './project-member.repository.js';
import { ProjectRepository } from './project.repository.js';
import { TemplateRepository } from './template.repository.js';
import { RoleRepository } from './role.repository.js';
import { SnapshotRepository, ValidationRuleRepository } from './intelligence.repository.js';
import { SecretBulkRepository } from './secret-bulk.repository.js';
import { KeyMigrationRepository } from './key-migration.repository.js';
import {
  EncryptionKeyRepository,
  SecretRepository,
  WorkspaceKeyConfigRepository,
  WorkspaceKeyRepository,
} from './secret.repository.js';
import { UserRepository } from './user.repository.js';
import { WorkspaceRepository } from './workspace.repository.js';

export {
  AuditRepository,
  type AuditEventInput,
  type ServiceAuditEventInput,
  type SystemAuditEventInput,
} from './audit.repository.js';
export {
  MachineIdentityRepository,
  type CredentialForExchange,
  type MachineEnvironmentGrants,
  type MachineGrantRecord,
  type MachineIdentityRecord,
  type MachineTokenRecord,
  type NewServiceCredential,
  type ServiceCredentialRecord,
} from './machine-identity.repository.js';
export {
  IntegrationRepository,
  type IntegrationConnectionRecord,
  type ManagedVariableRecord,
  type MappingRecord,
  type StoredCredential,
} from './integration.repository.js';
export {
  SyncJobRepository,
  type JobOutcome,
  type NewSyncJob,
  type SyncJobDetail,
  type SyncJobFilter,
} from './sync-job.repository.js';
export {
  AutomationRuleRepository,
  IntegrationApprovalRepository,
  type AutomationRuleRecord,
  type IntegrationApprovalRecord,
  type NewIntegrationApproval,
  type RuleFields,
} from './automation.repository.js';
export { NotificationRepository, type NewNotification } from './notification.repository.js';
export {
  ApprovalInboxRepository,
  ChangeRequestCommentRepository,
  ChangeRequestRepository,
  WORKSPACE_REQUEST_KIND,
  type AnyChangeRequestRecord,
  type WorkspaceChangeRequestRecord,
  SecretShareRepository,
  TemporaryAccessRepository,
  type ChangeRequestCommentRecord,
  type ChangeRequestItemRecord,
  type ChangeRequestListFilter,
  type ChangeRequestRecord,
  type ChangeRequestViewFilter,
  type InboxIntegrationApproval,
  type NewChangeRequest,
  type NewChangeRequestItem,
  type ProposedEnvelope,
  type SecretShareRecord,
  type StoredChangeRequestItem,
  type TemporaryAccessGrantRecord,
  type TemporaryAccessListFilter,
} from './collaboration.repository.js';
export {
  OidcTrustRepository,
  type NewOidcBinding,
  type OidcBindingForExchange,
  type OidcBindingRecord,
  type OidcPolicyPatch,
} from './oidc-trust.repository.js';
export { AuthStateRepository, MAX_STEP_UP_TTL_SECONDS } from './auth-state.repository.js';
export {
  effectiveInvitationStatus,
  InvitationRepository,
  type InvitationRecord,
  type ReceivedInvitationRecord,
} from './invitation.repository.js';
export {
  MembershipRepository,
  type ActiveMembership,
  type MemberRecord,
} from './membership.repository.js';
export {
  RoleRepository,
  type ScopedRoleRecord,
  type WorkspaceRoleRecord,
} from './role.repository.js';
export {
  ProjectRepository,
  type CreateProjectData,
  type NewEnvironmentData,
  type ProjectListQuery,
  type ProjectRecord,
  type ProjectViewer,
} from './project.repository.js';
export {
  EnvironmentRepository,
  type EnvironmentRecord,
  type EnvironmentWithGrants,
} from './environment.repository.js';
export {
  AccessRepository,
  type EnvironmentAccessContext,
  type ProjectAccessContext,
  type WorkspaceAccess,
} from './access.repository.js';
export { AccessPolicyRepository, type EnvironmentGrantRecord } from './access-policy.repository.js';
export {
  ActivityRepository,
  decodeActivityCursor,
  encodeActivityCursor,
  type ActivityRecord,
} from './activity.repository.js';
export {
  ProjectMemberRepository,
  type InheritedAccessRecord,
  type ProjectMemberRecord,
} from './project-member.repository.js';
export {
  EncryptionKeyRepository,
  SecretRepository,
  type NewSecretData,
  type NewSecretVersion,
  type SecretListQuery,
  type SecretMetadataPatch,
  type SecretRecord,
  type SecretSort,
  type SecretVersionRecord,
  type StoredSecretVersion,
  WORKSPACE_KEY_PROVIDER,
  WORKSPACE_KEY_PROVIDERS,
  WorkspaceKeyConfigRepository,
  WorkspaceKeyRepository,
  type WorkspaceKeyConfigRecord,
  type WorkspaceKeyCredentialRecord,
  type WorkspaceKeyProviderKind,
  type WorkspaceKeyRecord,
} from './secret.repository.js';
export {
  SecretBulkRepository,
  type BulkPatch,
  type SecretFilters,
  type SecretState,
  type ValueOverwrite,
  type VariableRow,
} from './secret-bulk.repository.js';
export {
  SnapshotRepository,
  ValidationRuleRepository,
  type SnapshotEntryData,
  type SnapshotRecord,
  type ValidationRuleData,
  type ValidationRuleRecord,
} from './intelligence.repository.js';
export { TemplateRepository, type TemplateRecord } from './template.repository.js';
export { UserRepository, type UserProfile, type VerifiedIdentity } from './user.repository.js';
export {
  slugify,
  WorkspaceRepository,
  type CreateWorkspaceData,
  type WorkspaceDetail,
  type WorkspaceSummary,
} from './workspace.repository.js';

/**
 * Binds every repository to one client. Inside a transaction, create the set
 * from the transaction client so all reads and writes share it:
 *
 *   await withTransaction(prisma, async (tx) => {
 *     const repos = createRepositories(tx);
 *     ...
 *   });
 */
export {
  KeyMaintenanceRepository,
  type EnvelopeQuery,
  type KeyReferenceCount,
  type StoredEnvelopeRow,
} from './key-maintenance.repository.js';

export {
  AuditSealRepository,
  type ChainHead,
  type NewSeal,
  type SealableEvent,
  type StoredSeal,
} from './audit-seal.repository.js';

export {
  MaintenanceJobRepository,
  RetentionRepository,
  type MaintenanceJobRecord,
  type MaintenanceJobStatus,
  type RetentionCounts,
  type RetentionCutoffs,
  type RetentionPolicyData,
  type RetentionPolicyRecord,
} from './retention.repository.js';

export {
  IdempotencyRepository,
  type BeginResult,
  type IdempotencyRequest,
  type StoredIdempotency,
} from './idempotency.repository.js';

export {
  CliAuthRepository,
  type CliSessionRecord,
  type DeviceGrantRecord,
  type DeviceGrantStatus,
  type NewCliSession,
} from './cli-auth.repository.js';

export {
  LifecycleRepository,
  RotationRepository,
  SecurityAlertRepository,
  type AuditGroup,
  type DetectionRuleRecord,
  type LifecycleCounts,
  type LifecycleDefaultsRecord,
  type LifecycleFilter,
  type LifecyclePolicyData,
  type LifecyclePolicyRecord,
  type LifecycleRow,
  type NewRotation,
  type NewSecurityAlert,
  type RotationAttemptRecord,
  type RotationCheckpoint,
  type RotationOutcome,
  type RotationRecord,
  type ScheduledPolicy,
  type SecurityAlertFilter,
  type SecurityAlertRecord,
  type StagedReplacement,
} from './lifecycle.repository.js';

export function createRepositories(db: DbClient) {
  return {
    lifecycle: new LifecycleRepository(db),
    rotations: new RotationRepository(db),
    securityAlerts: new SecurityAlertRepository(db),
    access: new AccessRepository(db),
    accessPolicies: new AccessPolicyRepository(db),
    activity: new ActivityRepository(db),
    audit: new AuditRepository(db),
    auditSeals: new AuditSealRepository(db),
    authState: new AuthStateRepository(db),
    cliAuth: new CliAuthRepository(db),
    invitations: new InvitationRepository(db),
    machineIdentities: new MachineIdentityRepository(db),
    oidcTrust: new OidcTrustRepository(db),
    integrations: new IntegrationRepository(db),
    syncJobs: new SyncJobRepository(db),
    automationRules: new AutomationRuleRepository(db),
    integrationApprovals: new IntegrationApprovalRepository(db),
    notifications: new NotificationRepository(db),
    changeRequests: new ChangeRequestRepository(db),
    changeRequestComments: new ChangeRequestCommentRepository(db),
    temporaryAccess: new TemporaryAccessRepository(db),
    secretShares: new SecretShareRepository(db),
    approvalInbox: new ApprovalInboxRepository(db),
    memberships: new MembershipRepository(db),
    projects: new ProjectRepository(db),
    projectMembers: new ProjectMemberRepository(db),
    templates: new TemplateRepository(db),
    roles: new RoleRepository(db),
    environments: new EnvironmentRepository(db),
    idempotency: new IdempotencyRepository(db),
    encryptionKeys: new EncryptionKeyRepository(db),
    workspaceKeys: new WorkspaceKeyRepository(db),
    keyMigration: new KeyMigrationRepository(db),
    workspaceKeyConfigs: new WorkspaceKeyConfigRepository(db),
    keyMaintenance: new KeyMaintenanceRepository(db),
    maintenanceJobs: new MaintenanceJobRepository(db),
    retention: new RetentionRepository(db),
    secrets: new SecretRepository(db),
    secretBulk: new SecretBulkRepository(db),
    snapshots: new SnapshotRepository(db),
    validationRules: new ValidationRuleRepository(db),
    users: new UserRepository(db),
    workspaces: new WorkspaceRepository(db),
  };
}

export type Repositories = ReturnType<typeof createRepositories>;
export {
  ENVELOPE_KINDS,
  KeyMigrationRepository,
  type EnvelopeCount,
  type EnvelopeKind,
  type MigratableEnvelope,
} from './key-migration.repository.js';
