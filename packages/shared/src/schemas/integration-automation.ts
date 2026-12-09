import { z } from 'zod';
import {
  INTEGRATION_PROVIDER_KEYS,
  type IntegrationConnectionKind,
  type ProviderCapabilities,
} from '../domain/integration-providers.js';
import { SYNC_JOB_STATUSES } from '../domain/sync-job.js';
import { paginatedSchema, paginationQuerySchema } from './projects.js';

/**
 * The automation layer over deployment integrations (Phase 5C): durable jobs
 * and their attempts, automation rules, approvals, connection health and drift
 * reports. Names and states only, never values. See
 * docs/integrations/sync-engine.md and docs/integrations/automation.md.
 */

export const AUTOMATION_LIMITS = {
  maxRulesPerProject: 50,
  minIntervalMinutes: 15,
  maxIntervalMinutes: 43_200,
  /** How often a secret update rule looks for new versions. */
  secretUpdatePollMinutes: 5,
  approvalTtlHours: 24,
  policyRequestTtlHours: 168,
  maxPolicyValidityDays: 90,
} as const;

export const AUTOMATION_ERROR_CODES = {
  RULE_NAME_TAKEN: 'RULE_NAME_TAKEN',
  RULE_LIMIT_REACHED: 'RULE_LIMIT_REACHED',
  /** The rule's creator no longer holds what the rule needs. */
  ACTOR_NOT_AUTHORIZED: 'ACTOR_NOT_AUTHORIZED',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  APPROVAL_EXPIRED: 'APPROVAL_EXPIRED',
  APPROVAL_DENIED: 'APPROVAL_DENIED',
  /** Requesters cannot approve their own run or policy. */
  APPROVAL_SELF_DECISION: 'APPROVAL_SELF_DECISION',
  APPROVAL_NOT_OPEN: 'APPROVAL_NOT_OPEN',
  JOB_NOT_RETRYABLE: 'JOB_NOT_RETRYABLE',
  JOB_NOT_CANCELLABLE: 'JOB_NOT_CANCELLABLE',
  /** The worker stopped without knowing whether a provider write landed. */
  OUTCOME_UNCERTAIN: 'OUTCOME_UNCERTAIN',
  /** The worker that owned the job stopped responding. */
  WORKER_LOST: 'WORKER_LOST',
  MAPPING_REMOVED: 'MAPPING_REMOVED',
  CAPABILITY_UNSUPPORTED: 'CAPABILITY_UNSUPPORTED',
} as const;

const CONTROL = /[\p{Cc}\p{Cf}]/u;
const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((v) => !CONTROL.test(v), 'Remove control characters');
const planHash = z.string().regex(/^[0-9a-f]{64}$/);
const userRef = z.object({ id: z.uuid(), email: z.string(), displayName: z.string().nullable() });
const timestamp = z.iso.datetime();

/* --------------------------------------------------------------------- jobs */

export const syncJobStatusSchema = z.enum(SYNC_JOB_STATUSES);
export const syncTriggerSchema = z.enum([
  'MANUAL',
  'SCHEDULED',
  'SECRET_CHANGED',
  'RECONCILIATION',
]);
export type SyncTrigger = z.infer<typeof syncTriggerSchema>;

export const syncAttemptStatusSchema = z.enum([
  'RUNNING',
  'SUCCEEDED',
  'PARTIAL',
  'FAILED',
  'CANCELLED',
  'LOST',
]);

export const syncAttemptSchema = z.object({
  id: z.uuid(),
  number: z.number().int(),
  status: syncAttemptStatusSchema,
  startedAt: timestamp,
  finishedAt: timestamp.nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  counts: z.record(z.string(), z.number().int()),
  /** A provider write that may or may not have landed when the worker stopped. */
  uncertainKey: z.string().nullable(),
});
export type SyncAttempt = z.infer<typeof syncAttemptSchema>;
export const syncAttemptListSchema = paginatedSchema(syncAttemptSchema);
export type SyncAttemptList = z.infer<typeof syncAttemptListSchema>;

export const syncJobQuerySchema = paginationQuerySchema.extend({
  status: syncJobStatusSchema.optional(),
  integrationId: z.uuid().optional(),
  environmentId: z.uuid().optional(),
  provider: z.enum(INTEGRATION_PROVIDER_KEYS).optional(),
  from: timestamp.optional(),
  to: timestamp.optional(),
  /** Matches the integration's name or the reason given for the run. */
  search: z.string().trim().max(100).optional(),
});
export type SyncJobQuery = z.input<typeof syncJobQuerySchema>;

export const createSyncJobInputSchema = z
  .object({
    planHash,
    overwrite: z.boolean().default(false),
    removeManaged: z.boolean().default(false),
    confirmProtected: z.boolean().default(false),
    confirmProduction: z.boolean().default(false),
    reason: text(200).optional(),
    /** Run from a reconciliation preview rather than a sync preview. */
    reconcile: z.boolean().default(false),
  })
  .strict();
export type CreateSyncJobInput = z.input<typeof createSyncJobInputSchema>;

/* -------------------------------------------------------------------- rules */

export const automationTriggerSchema = z.enum([
  /** A saved configuration, run only when someone asks. */
  'MANUAL',
  'SCHEDULE',
  /** Runs when new secret versions are waiting to be copied. */
  'SECRET_UPDATE',
  /** Reports drift on a schedule. Never changes the provider. */
  'RECONCILIATION',
  /** Checks a connection on a schedule, usually to notice it recovering. */
  'HEALTH_CHECK',
]);
export type AutomationTrigger = z.infer<typeof automationTriggerSchema>;

export const ruleFailurePolicySchema = z.enum(['PAUSE_RULE', 'KEEP_ENABLED']);

const SCHEDULED_TRIGGERS: AutomationTrigger[] = ['SCHEDULE', 'RECONCILIATION', 'HEALTH_CHECK'];
const intervalMinutes = z
  .number()
  .int()
  .min(AUTOMATION_LIMITS.minIntervalMinutes, 'Run at most every 15 minutes')
  .max(AUTOMATION_LIMITS.maxIntervalMinutes, 'Run at least every 30 days');
const ruleName = text(100).min(1, 'Enter a name');

export const createAutomationRuleInputSchema = z
  .object({
    name: ruleName,
    integrationId: z.uuid(),
    /** The source environment and target come from the mapping. */
    mappingId: z.uuid().optional(),
    trigger: automationTriggerSchema,
    intervalMinutes: intervalMinutes.optional(),
    failurePolicy: ruleFailurePolicySchema.default('PAUSE_RULE'),
    /** Automation is opt in: a rule stays off until someone turns it on. */
    enabled: z.boolean().default(false),
  })
  .strict()
  .refine((v) => SCHEDULED_TRIGGERS.includes(v.trigger) === (v.intervalMinutes !== undefined), {
    message: 'Set an interval for scheduled triggers only',
    path: ['intervalMinutes'],
  })
  .refine((v) => v.trigger === 'HEALTH_CHECK' || v.mappingId !== undefined, {
    message: 'Choose a mapping',
    path: ['mappingId'],
  });
export type CreateAutomationRuleInput = z.input<typeof createAutomationRuleInputSchema>;

export const updateAutomationRuleInputSchema = z
  .object({
    name: ruleName.optional(),
    intervalMinutes: intervalMinutes.optional(),
    failurePolicy: ruleFailurePolicySchema.optional(),
    enabled: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Change at least one setting');
export type UpdateAutomationRuleInput = z.input<typeof updateAutomationRuleInputSchema>;

export const automationRuleSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  integrationId: z.uuid(),
  mappingId: z.uuid().nullable(),
  source: z.object({ id: z.uuid(), name: z.string(), isProtected: z.boolean() }).nullable(),
  target: z.string().nullable(),
  trigger: automationTriggerSchema,
  enabled: z.boolean(),
  intervalMinutes: z.number().int().nullable(),
  failurePolicy: ruleFailurePolicySchema,
  consecutiveFailures: z.number().int(),
  pausedAt: timestamp.nullable(),
  pausedReason: z.string().nullable(),
  lastEvaluatedAt: timestamp.nullable(),
  nextEvaluationAt: timestamp.nullable(),
  lastJobId: z.uuid().nullable(),
  /** Runs to a protected target need approval each time unless a policy covers them. */
  policy: z.object({
    required: z.boolean(),
    active: z.boolean(),
    approvedBy: userRef.nullable(),
    expiresAt: timestamp.nullable(),
  }),
  createdBy: userRef.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type AutomationRule = z.infer<typeof automationRuleSchema>;
export const automationRuleListSchema = z.object({ items: z.array(automationRuleSchema) });
export type AutomationRuleList = z.infer<typeof automationRuleListSchema>;

/* ---------------------------------------------------------------- approvals */

export const approvalKindSchema = z.enum(['SYNC_RUN', 'AUTOMATION_POLICY']);
export const approvalStatusSchema = z.enum([
  'PENDING',
  'APPROVED',
  'DENIED',
  'CANCELLED',
  'EXPIRED',
]);
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;

export const integrationApprovalSchema = z.object({
  id: z.uuid(),
  kind: approvalKindSchema,
  status: approvalStatusSchema,
  integrationId: z.uuid(),
  mappingId: z.uuid().nullable(),
  environment: z.object({ id: z.uuid(), name: z.string(), isProtected: z.boolean() }),
  target: z.string().nullable(),
  jobId: z.uuid().nullable(),
  ruleId: z.uuid().nullable(),
  /** The exact plan or policy this covers; a different one needs a new approval. */
  planHash: z.string().nullable(),
  /** Planned change counts and key names. Never values. */
  summary: z.object({
    counts: z.record(z.string(), z.number().int()),
    keys: z.array(z.string()),
    truncated: z.boolean(),
  }),
  requiredApprovals: z.number().int(),
  approvals: z.number().int(),
  requestedBy: userRef.nullable(),
  expiresAt: timestamp,
  decidedAt: timestamp.nullable(),
  createdAt: timestamp,
  decisions: z.array(
    z.object({
      reviewer: userRef,
      decision: z.enum(['APPROVED', 'REJECTED']),
      comment: z.string().nullable(),
      createdAt: timestamp,
    }),
  ),
  /** The caller could decide this approval now. */
  canDecide: z.boolean(),
});
export type IntegrationApproval = z.infer<typeof integrationApprovalSchema>;
export const integrationApprovalListSchema = z.object({
  items: z.array(integrationApprovalSchema),
});
export type IntegrationApprovalList = z.infer<typeof integrationApprovalListSchema>;

export const approvalQuerySchema = z.object({ status: approvalStatusSchema.optional() });
export const decideApprovalInputSchema = z.object({ comment: text(500).optional() }).strict();
export type DecideApprovalInput = z.input<typeof decideApprovalInputSchema>;

/* ------------------------------------------------------------------- health */

export const integrationHealthStatusSchema = z.enum([
  'ACTIVE',
  'DEGRADED',
  'AUTH_EXPIRED',
  'PERMISSION_DENIED',
  'PROVIDER_UNAVAILABLE',
  'DISABLED',
  'UNKNOWN',
]);
export type IntegrationHealthStatus = z.infer<typeof integrationHealthStatusSchema>;

export const integrationHealthCheckSchema = z.object({
  id: z.uuid(),
  status: integrationHealthStatusSchema,
  errorCode: z.string().nullable(),
  latencyMs: z.number().int().nullable(),
  trigger: z.enum(['manual', 'scheduled', 'rule']),
  checkedAt: timestamp,
});
export type IntegrationHealthCheck = z.infer<typeof integrationHealthCheckSchema>;

export const integrationHealthSchema = z.object({
  integrationId: z.uuid(),
  status: integrationHealthStatusSchema,
  consecutiveFailures: z.number().int(),
  lastCheckedAt: timestamp.nullable(),
  nextCheckAt: timestamp.nullable(),
  history: z.array(integrationHealthCheckSchema),
});
export type IntegrationHealth = z.infer<typeof integrationHealthSchema>;

/* -------------------------------------------------------------------- drift */

export const driftKindSchema = z.enum([
  /** Metadata agrees. The value itself was not compared. */
  'NO_DRIFT_DETECTED',
  /** A newer EnvVault version has not been copied yet. */
  'STALE_VERSION',
  /** EnvVault has this variable and has never copied it. */
  'NOT_SYNCED',
  /** EnvVault wrote this variable and the provider no longer has it. */
  'MISSING_MANAGED',
  'CHANGED_EXTERNALLY',
  /** A provider variable with this key exists that EnvVault did not create. */
  'UNMANAGED_CONFLICT',
  /** The provider variable also targets other environments. */
  'MAPPING_DISCREPANCY',
  /** EnvVault manages it but the key left the environment. */
  'ORPHANED_MANAGED',
]);
export type DriftKind = z.infer<typeof driftKindSchema>;

export const driftVerificationSchema = z.enum(['VALUE_NOT_VERIFIABLE', 'NOT_APPLICABLE']);

export const driftItemSchema = z.object({
  key: z.string(),
  kind: driftKindSchema,
  verification: driftVerificationSchema,
  /** What a reconciliation run would do with this key if it were confirmed. */
  plannedAction: z.enum(['create', 'update', 'unchanged', 'conflict', 'remove']),
});

export const driftReportSchema = z.object({
  mappingId: z.uuid(),
  checkedAt: timestamp,
  status: z.enum(['NO_DRIFT_DETECTED', 'DRIFTED', 'TARGET_MISSING']),
  items: z.array(driftItemSchema),
  counts: z.partialRecord(driftKindSchema, z.number().int()),
  /** Provider variables EnvVault does not manage; reconciliation never touches them. */
  unrelated: z.number().int(),
  planHash: planHash.nullable(),
  lastSuccessfulSyncAt: timestamp.nullable(),
  /** Vercel never returns values, so equality can only be inferred from metadata. */
  limitations: z.array(z.string()),
});
export type DriftReport = z.infer<typeof driftReportSchema>;

/**
 * One mapping whose last drift check found differences. Counts and names only:
 * no variable key and no value. Strict, so nothing else can ride along.
 */
export const workspaceDriftItemSchema = z
  .object({
    mappingId: z.uuid(),
    integrationId: z.uuid(),
    integrationName: z.string(),
    projectId: z.uuid(),
    projectName: z.string(),
    environmentId: z.uuid(),
    environmentName: z.string(),
    isProtected: z.boolean(),
    status: z.enum(['DRIFTED', 'TARGET_MISSING']),
    /** Variables that differ, summed over every kind of difference. */
    differences: z.number().int(),
    checkedAt: timestamp,
  })
  .strict();

/** Stored results of earlier checks. Reading this asks the provider nothing. */
export const workspaceDriftSchema = z
  .object({
    items: z.array(workspaceDriftItemSchema),
    /** Mappings the caller can see that have been checked at least once. */
    checked: z.number().int(),
  })
  .strict();
export type WorkspaceDrift = z.infer<typeof workspaceDriftSchema>;

/* ------------------------------------------------------------------ summary */

const capabilitiesSchema = z.object({
  credentialHealthChecks: z.boolean(),
  outboundSync: z.boolean(),
  reconciliation: z.boolean(),
  remoteDeletion: z.boolean(),
  webhooks: z.boolean(),
  environmentMapping: z.boolean(),
  runtimeRetrieval: z.boolean(),
  oidcFederation: z.boolean(),
}) satisfies z.ZodType<ProviderCapabilities>;

export const integrationConnectionSummarySchema = z.object({
  id: z.uuid(),
  provider: z.enum(INTEGRATION_PROVIDER_KEYS),
  name: z.string(),
  status: z.enum(['ACTIVE', 'DISABLED', 'ERROR', 'DISCONNECTED']),
  health: integrationHealthStatusSchema,
  linkedProject: z.string().nullable(),
  mappings: z.array(
    z.object({
      id: z.uuid(),
      environment: z.object({ id: z.uuid(), name: z.string(), isProtected: z.boolean() }),
      target: z.string(),
      lastSyncedAt: timestamp.nullable(),
    }),
  ),
  lastSuccessfulSyncAt: timestamp.nullable(),
  lastFailedSyncAt: timestamp.nullable(),
  pendingJobs: z.number().int(),
  pendingApprovals: z.number().int(),
  rules: z.number().int(),
});
export type IntegrationConnectionSummary = z.infer<typeof integrationConnectionSummarySchema>;

const connectionKinds = z.enum([
  'stored_credential',
  'federated_binding',
  'runtime_client',
]) satisfies z.ZodType<IntegrationConnectionKind>;

export const integrationSummarySchema = z.object({
  providers: z.array(
    z.object({
      key: z.enum(INTEGRATION_PROVIDER_KEYS),
      label: z.string(),
      connectionKind: connectionKinds,
      capabilities: capabilitiesSchema,
      /** Connections, bindings or null where nothing here can be counted. */
      configured: z.number().int().nullable(),
    }),
  ),
  connections: z.array(integrationConnectionSummarySchema),
  totals: z.object({
    pendingJobs: z.number().int(),
    pendingApprovals: z.number().int(),
    failedLast24Hours: z.number().int(),
    enabledRules: z.number().int(),
  }),
});
export type IntegrationSummary = z.infer<typeof integrationSummarySchema>;
