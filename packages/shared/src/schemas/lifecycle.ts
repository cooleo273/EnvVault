import { z } from 'zod';
import {
  ALERT_KINDS,
  ALERT_SEVERITIES,
  ALERT_STATUSES,
  ALERT_TYPES,
  CREDENTIAL_CATEGORIES,
  DETECTION_RULE_LIMITS,
  EXPIRY_SOURCES,
  LIFECYCLE_DEFAULTS,
  LIFECYCLE_HEALTH,
  LIFECYCLE_STATUSES,
  LIFECYCLE_WORKFLOW,
  ROTATION_MODES,
  ROTATION_STATUSES,
  ROTATION_STEPS,
  ROTATION_TRIGGERS,
  VALIDATION_STATUSES,
} from '../domain/lifecycle.js';
import { paginatedSchema, paginationQuerySchema } from './projects.js';
import { secretTypeSchema } from './secrets.js';

/**
 * Credential lifecycle, rotation and security alerts. Nothing in this file
 * can carry a secret value in a response: the only value that travels is the
 * replacement a person supplies for a manual rotation, and it travels inward.
 */

export const LIFECYCLE_ERROR_CODES = {
  LIFECYCLE_POLICY_REQUIRED: 'LIFECYCLE_POLICY_REQUIRED',
  /** Unknown, unavailable here, or its configuration was refused. */
  ROTATION_PROVIDER_INVALID: 'ROTATION_PROVIDER_INVALID',
  /** One rotation at a time per credential. */
  ROTATION_IN_PROGRESS: 'ROTATION_IN_PROGRESS',
  ROTATION_VALUE_REQUIRED: 'ROTATION_VALUE_REQUIRED',
  ROTATION_VALUE_NOT_ALLOWED: 'ROTATION_VALUE_NOT_ALLOWED',
  /** The provider cannot keep two credentials alive, so the outage has to be accepted first. */
  ROTATION_PLAN_REQUIRED: 'ROTATION_PLAN_REQUIRED',
  ROTATION_NOT_CANCELLABLE: 'ROTATION_NOT_CANCELLABLE',
  ROTATION_NOT_RETRYABLE: 'ROTATION_NOT_RETRYABLE',
  /** The provider's state is unknown; a person confirms what they found before a retry. */
  ROTATION_ACKNOWLEDGEMENT_REQUIRED: 'ROTATION_ACKNOWLEDGEMENT_REQUIRED',
  ROTATION_VALIDATION_FAILED: 'ROTATION_VALIDATION_FAILED',
  ROTATION_PROVIDER_FAILED: 'ROTATION_PROVIDER_FAILED',
  ROTATION_OUTCOME_UNCERTAIN: 'ROTATION_OUTCOME_UNCERTAIN',
  ROTATION_NOT_AUTHORIZED: 'ROTATION_NOT_AUTHORIZED',
  ROTATION_APPROVAL_MISSING: 'ROTATION_APPROVAL_MISSING',
  ROTATION_SYNC_INCOMPLETE: 'ROTATION_SYNC_INCOMPLETE',
  ROTATION_REVOCATION_FAILED: 'ROTATION_REVOCATION_FAILED',
  ROTATION_TARGET_INVALID: 'ROTATION_TARGET_INVALID',
  ROTATION_WORKER_LOST: 'ROTATION_WORKER_LOST',
  ALERT_ALREADY_RESOLVED: 'ALERT_ALREADY_RESOLVED',
  ALERT_ASSIGNEE_INVALID: 'ALERT_ASSIGNEE_INVALID',
} as const;

const CONTROL = /[\p{Cc}\p{Cf}]/u;
const line = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Use at most ${String(max)} characters`)
    .refine((v) => !CONTROL.test(v), 'Remove control characters');
const timestamp = z.iso.datetime();
const userRef = z.object({ id: z.uuid(), email: z.string(), displayName: z.string().nullable() });

export const lifecycleStatusSchema = z.enum(LIFECYCLE_STATUSES);
export const lifecycleHealthSchema = z.enum(LIFECYCLE_HEALTH);
export const lifecycleWorkflowSchema = z.enum(LIFECYCLE_WORKFLOW);
export const credentialCategorySchema = z.enum(CREDENTIAL_CATEGORIES);
export const rotationModeSchema = z.enum(ROTATION_MODES);
export const validationStatusSchema = z.enum(VALIDATION_STATUSES);
export const rotationStatusSchema = z.enum(ROTATION_STATUSES);
export const rotationStepSchema = z.enum(ROTATION_STEPS);
export const rotationTriggerSchema = z.enum(ROTATION_TRIGGERS);
export const alertSeveritySchema = z.enum(ALERT_SEVERITIES);
export const alertKindSchema = z.enum(ALERT_KINDS);
export const alertStatusSchema = z.enum(ALERT_STATUSES);
export const alertTypeSchema = z.enum(ALERT_TYPES);

const warningDays = z
  .array(z.number().int().min(1).max(365))
  .min(1)
  .max(LIFECYCLE_DEFAULTS.maxWarningThresholds)
  .transform((days) => [...new Set(days)].sort((a, b) => b - a));

/**
 * Settings a provider adapter understands. Flat and small on purpose: there
 * is no field for a URL or a host, so a policy cannot point EnvVault at an
 * address of someone's choosing. Each adapter validates its own keys.
 */
export const providerConfigSchema = z
  .record(
    z.string().regex(/^[a-z][A-Za-z0-9]{0,39}$/),
    z.union([z.string().max(200), z.number(), z.boolean()]),
  )
  .refine((config) => Object.keys(config).length <= 16, 'Use at most 16 settings');
export type ProviderConfig = z.infer<typeof providerConfigSchema>;

/* ------------------------------------------------------------------ policies */

export const lifecyclePolicyInputSchema = z
  .object({
    category: credentialCategorySchema.default('OTHER'),
    ownerUserId: z.uuid().nullable().default(null),
    ownerTeam: line(100).nullable().default(null),
    /** When the credential itself ends, as its issuer states it. Null means unknown. */
    expiresAt: timestamp.nullable().default(null),
    rotationIntervalDays: z.number().int().min(1).max(3650).nullable().default(null),
    /** Null inherits the environment's thresholds, then the built in ones. */
    warningDays: warningDays.nullable().default(null),
    /** How long the previous credential stays valid after the new one is stored. */
    graceHours: z.number().int().min(0).max(720).default(0),
    requireApproval: z.boolean().default(false),
    autoRotate: z.boolean().default(false),
    mode: rotationModeSchema.default('MANUAL'),
    provider: z.string().trim().min(1).max(40).nullable().default(null),
    providerConfig: providerConfigSchema.default({}),
    notifyUserIds: z
      .array(z.uuid())
      .max(LIFECYCLE_DEFAULTS.maxNotifyUsers)
      .transform((ids) => [...new Set(ids)])
      .default([]),
    escalateAfterHours: z.number().int().min(1).max(720).nullable().default(null),
    /** Integration mappings a rotation of this credential synchronises afterwards. */
    syncMappingIds: z
      .array(z.uuid())
      .max(LIFECYCLE_DEFAULTS.maxSyncTargets)
      .transform((ids) => [...new Set(ids)])
      .default([]),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.mode === 'MANAGED' && !v.provider) {
      ctx.addIssue({ code: 'custom', path: ['provider'], message: 'Choose a rotation provider' });
    }
    if (v.mode === 'MANUAL' && v.autoRotate) {
      ctx.addIssue({
        code: 'custom',
        path: ['autoRotate'],
        message: 'Only a managed credential can rotate by itself',
      });
    }
    if (v.autoRotate && v.rotationIntervalDays === null && v.expiresAt === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['autoRotate'],
        message: 'Set a rotation interval or an expiry date first',
      });
    }
  });
export type LifecyclePolicyInput = z.input<typeof lifecyclePolicyInputSchema>;

/** Defaults an environment gives the policies of its credentials. */
export const lifecycleDefaultsInputSchema = z
  .object({
    warningDays: warningDays.nullable().default(null),
    rotationIntervalDays: z.number().int().min(1).max(3650).nullable().default(null),
    requireApproval: z.boolean().default(false),
  })
  .strict();
export type LifecycleDefaultsInput = z.input<typeof lifecycleDefaultsInputSchema>;

export const lifecycleDefaultsSchema = z.object({
  warningDays: z.array(z.number().int()).nullable(),
  rotationIntervalDays: z.number().int().nullable(),
  requireApproval: z.boolean(),
  updatedAt: timestamp.nullable(),
});
export type LifecycleDefaults = z.infer<typeof lifecycleDefaultsSchema>;

export const lifecyclePolicySchema = z.object({
  id: z.uuid(),
  category: credentialCategorySchema,
  owner: userRef.nullable(),
  ownerTeam: z.string().nullable(),
  expiresAt: timestamp.nullable(),
  expirySource: z.enum(EXPIRY_SOURCES).nullable(),
  rotationIntervalDays: z.number().int().nullable(),
  /** What applies after inheritance, and where each value came from. */
  effective: z.object({
    warningDays: z.array(z.number().int()),
    warningDaysSource: z.enum(['POLICY', 'ENVIRONMENT', 'DEFAULT']),
    rotationIntervalDays: z.number().int().nullable(),
    rotationIntervalSource: z.enum(['POLICY', 'ENVIRONMENT', 'NONE']),
    requireApproval: z.boolean(),
    /** POLICY, ENVIRONMENT (its defaults) or REVIEW (the environment asks for reviewers). */
    approvalSources: z.array(z.enum(['POLICY', 'ENVIRONMENT', 'REVIEW'])),
  }),
  warningDays: z.array(z.number().int()).nullable(),
  graceHours: z.number().int(),
  requireApproval: z.boolean(),
  autoRotate: z.boolean(),
  paused: z.boolean(),
  mode: rotationModeSchema,
  provider: z.string().nullable(),
  providerConfig: providerConfigSchema,
  /** The provider's own id for the current credential. An identifier, never a credential. */
  externalCredentialId: z.string().nullable(),
  notifyUsers: z.array(userRef),
  escalateAfterHours: z.number().int().nullable(),
  syncMappingIds: z.array(z.uuid()),
  lastRotatedAt: timestamp.nullable(),
  nextRotationAt: timestamp.nullable(),
  verification: z.object({
    status: validationStatusSchema.nullable(),
    checkedAt: timestamp.nullable(),
  }),
  revokedAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type LifecyclePolicy = z.infer<typeof lifecyclePolicySchema>;

const secretRef = z.object({
  id: z.uuid(),
  key: z.string(),
  type: secretTypeSchema,
  currentVersion: z.number().int().nullable(),
  createdAt: timestamp,
});
const environmentRef = z.object({ id: z.uuid(), name: z.string(), isProtected: z.boolean() });
const projectRef = z.object({ id: z.uuid(), name: z.string() });

export const rotationTargetSchema = z.object({
  mappingId: z.uuid(),
  connectionId: z.uuid(),
  connectionName: z.string(),
  provider: z.string(),
  target: z.string(),
  /** Whether the caller could start this synchronisation themselves. */
  authorized: z.boolean(),
  /** A synchronisation from a protected source waits for its own reviewer. */
  needsApproval: z.boolean(),
});
export type RotationTarget = z.infer<typeof rotationTargetSchema>;

export const rotationTargetResultSchema = z.object({
  mappingId: z.uuid(),
  target: z.string(),
  jobId: z.uuid().nullable(),
  /**
   * SYNCED means the provider accepted the write. It does not mean running
   * applications picked the value up; `adoption` says what is known about that.
   */
  status: z.enum(['PENDING', 'SYNCED', 'FAILED', 'AWAITING_APPROVAL', 'REFUSED', 'TIMED_OUT']),
  adoption: z.enum(['NOT_VERIFIABLE', 'VERIFIED']),
  errorCode: z.string().nullable(),
});
export type RotationTargetResult = z.infer<typeof rotationTargetResultSchema>;

/* ----------------------------------------------------------------- rotations */

export const requestRotationInputSchema = z
  .object({
    reason: line(500).optional(),
    /** The replacement, for a manual credential. Encrypted on arrival and never returned. */
    value: z.string().min(1).max(65_536).optional(),
    /** The replacement's own expiry, for a manual credential. Omit when unknown. */
    expiresAt: timestamp.nullable().optional(),
    /** Defaults to the policy's targets. Each one must be allowed for the caller. */
    syncMappingIds: z
      .array(z.uuid())
      .max(LIFECYCLE_DEFAULTS.maxSyncTargets)
      .transform((ids) => [...new Set(ids)])
      .optional(),
    reviewerIds: z
      .array(z.uuid())
      .max(10)
      .transform((ids) => [...new Set(ids)])
      .default([]),
    /** Required where the provider cannot keep the old and new credential alive together. */
    acceptDowntime: z.boolean().default(false),
  })
  .strict();
export type RequestRotationInput = z.input<typeof requestRotationInputSchema>;

export const retryRotationInputSchema = z
  .object({
    /** Confirms someone checked the provider after an uncertain outcome. */
    acknowledgeExternalState: z.boolean().default(false),
    value: z.string().min(1).max(65_536).optional(),
  })
  .strict();
export type RetryRotationInput = z.input<typeof retryRotationInputSchema>;

export const rotationAttemptSchema = z.object({
  number: z.number().int(),
  status: z.enum(['RUNNING', 'SUCCEEDED', 'FAILED', 'ABANDONED']),
  /** The step that was running when the attempt ended. */
  step: rotationStepSchema,
  errorCode: z.string().nullable(),
  startedAt: timestamp,
  finishedAt: timestamp.nullable(),
});
export type RotationAttempt = z.infer<typeof rotationAttemptSchema>;

export const rotationSchema = z.object({
  id: z.uuid(),
  secret: z.object({ id: z.uuid(), key: z.string() }),
  environment: environmentRef,
  project: projectRef,
  status: rotationStatusSchema,
  step: rotationStepSchema,
  trigger: rotationTriggerSchema,
  mode: rotationModeSchema,
  provider: z.string().nullable(),
  reason: z.string().nullable(),
  requestedBy: userRef.nullable(),
  changeRequestId: z.uuid().nullable(),
  retryOfId: z.uuid().nullable(),
  attempt: z.number().int(),
  maxAttempts: z.number().int(),
  previousVersion: z.number().int().nullable(),
  newVersion: z.number().int().nullable(),
  validation: validationStatusSchema.nullable(),
  /**
   * What is known about the provider's side: which steps it confirmed. Read
   * this after a failure before deciding what to do by hand.
   */
  external: z.object({
    created: z.boolean(),
    activated: z.boolean(),
    previousRevoked: z.boolean(),
    replacementRevoked: z.boolean(),
    uncertainStep: rotationStepSchema.nullable(),
  }),
  targets: z.array(rotationTargetResultSchema),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  scheduledAt: timestamp,
  /** Set while WAITING: what the rotation waits for. */
  waitingFor: z.enum(['SYNC', 'GRACE_PERIOD']).nullable(),
  startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
  createdAt: timestamp,
  can: z.object({ cancel: z.boolean(), retry: z.boolean() }),
});
export type Rotation = z.infer<typeof rotationSchema>;

export const rotationDetailSchema = rotationSchema.extend({
  attempts: z.array(rotationAttemptSchema),
});
export type RotationDetail = z.infer<typeof rotationDetailSchema>;

export const rotationListSchema = paginatedSchema(rotationSchema);
export type RotationList = z.infer<typeof rotationListSchema>;

export const rotationQuerySchema = paginationQuerySchema.extend({
  status: rotationStatusSchema.optional(),
});
export type RotationQuery = z.input<typeof rotationQuerySchema>;

export const rotationPreviewSchema = z.object({
  mode: rotationModeSchema,
  provider: z.string().nullable(),
  requiresApproval: z.boolean(),
  requiresStepUp: z.boolean(),
  /** False where the provider replaces the credential in place: expect an outage. */
  overlapSupported: z.boolean(),
  currentVersion: z.number().int().nullable(),
  targets: z.array(rotationTargetSchema),
});
export type RotationPreview = z.infer<typeof rotationPreviewSchema>;

/* ------------------------------------------------------------------ overview */

export const lifecycleEntrySchema = z.object({
  secret: secretRef,
  environment: environmentRef,
  project: projectRef,
  status: lifecycleStatusSchema,
  health: lifecycleHealthSchema,
  workflow: lifecycleWorkflowSchema,
  /** The rotation interval elapsed. A policy fact, not a statement about the credential. */
  rotationDue: z.boolean(),
  policy: lifecyclePolicySchema.nullable(),
  activeRotationId: z.uuid().nullable(),
  can: z.object({ manage: z.boolean(), rotate: z.boolean() }),
});
export type LifecycleEntry = z.infer<typeof lifecycleEntrySchema>;

export const lifecycleListSchema = paginatedSchema(lifecycleEntrySchema);
export type LifecycleList = z.infer<typeof lifecycleListSchema>;

export const lifecycleQuerySchema = paginationQuerySchema.extend({
  projectId: z.uuid().optional(),
  environmentId: z.uuid().optional(),
  ownerUserId: z.uuid().optional(),
  provider: z.string().trim().max(40).optional(),
  status: lifecycleStatusSchema.optional(),
  expiresBefore: timestamp.optional(),
  expiresAfter: timestamp.optional(),
  q: z.string().trim().max(100).optional(),
  /** Credentials without a policy are left out unless asked for. */
  managedOnly: z.stringbool().default(true),
});
export type LifecycleQuery = z.input<typeof lifecycleQuerySchema>;

export const lifecycleSummarySchema = z.object({
  managed: z.number().int(),
  expiringSoon: z.number().int(),
  expired: z.number().int(),
  unknownExpiry: z.number().int(),
  rotationDue: z.number().int(),
  upcomingRotations: z.number().int(),
  activeRotations: z.number().int(),
  failedRotations: z.number().int(),
  pendingApprovals: z.number().int(),
  openAlerts: z.number().int(),
  /** Seven days ahead, for `upcomingRotations`. */
  horizonDays: z.number().int(),
  generatedAt: timestamp,
});
export type LifecycleSummary = z.infer<typeof lifecycleSummarySchema>;

export const rotationProviderSchema = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string(),
  /** False for an adapter that is described but cannot run here. */
  available: z.boolean(),
  unavailableReason: z.string().nullable(),
  capabilities: z.object({
    create: z.boolean(),
    validate: z.boolean(),
    activate: z.boolean(),
    revoke: z.boolean(),
    status: z.boolean(),
    identify: z.boolean(),
    overlap: z.boolean(),
    recover: z.boolean(),
    reportsExpiry: z.boolean(),
  }),
  settings: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      type: z.enum(['string', 'number', 'boolean', 'choice']),
      choices: z.array(z.string()),
      required: z.boolean(),
    }),
  ),
});
export type RotationProviderInfo = z.infer<typeof rotationProviderSchema>;

export const rotationProviderListSchema = z.object({ items: z.array(rotationProviderSchema) });
export type RotationProviderList = z.infer<typeof rotationProviderListSchema>;

export const verificationResultSchema = z.object({
  status: validationStatusSchema,
  checkedAt: timestamp,
  expiresAt: timestamp.nullable(),
});
export type VerificationResult = z.infer<typeof verificationResultSchema>;

/* -------------------------------------------------------------------- alerts */

export const securityAlertSchema = z.object({
  id: z.uuid(),
  type: alertTypeSchema,
  kind: alertKindSchema,
  severity: alertSeveritySchema,
  status: alertStatusSchema,
  title: z.string(),
  /** Counts, windows and ids. Never a value, a token or request content. */
  detail: z.object({
    count: z.number().int().nullable(),
    threshold: z.number().int().nullable(),
    windowMinutes: z.number().int().nullable(),
    secretKey: z.string().nullable(),
    errorCode: z.string().nullable(),
    daysLeft: z.number().int().nullable(),
    /** Set when the activity belongs to a machine identity instead of a person. */
    serviceIdentityId: z.uuid().nullable(),
  }),
  project: projectRef.nullable(),
  environment: environmentRef.nullable(),
  secretId: z.uuid().nullable(),
  rotationId: z.uuid().nullable(),
  subject: userRef.nullable(),
  assignee: userRef.nullable(),
  acknowledgedBy: userRef.nullable(),
  acknowledgedAt: timestamp.nullable(),
  resolvedAt: timestamp.nullable(),
  escalatedAt: timestamp.nullable(),
  occurrences: z.number().int(),
  firstSeenAt: timestamp,
  lastSeenAt: timestamp,
  link: z.string().nullable(),
  can: z.object({ manage: z.boolean() }),
});
export type SecurityAlert = z.infer<typeof securityAlertSchema>;

export const securityAlertListSchema = paginatedSchema(securityAlertSchema);
export type SecurityAlertList = z.infer<typeof securityAlertListSchema>;

export const securityAlertQuerySchema = paginationQuerySchema.extend({
  status: alertStatusSchema.optional(),
  severity: alertSeveritySchema.optional(),
  kind: alertKindSchema.optional(),
  type: alertTypeSchema.optional(),
  projectId: z.uuid().optional(),
  environmentId: z.uuid().optional(),
  assignedToMe: z.stringbool().default(false),
});
export type SecurityAlertQuery = z.input<typeof securityAlertQuerySchema>;

export const updateSecurityAlertInputSchema = z
  .object({
    status: z.enum(['ACKNOWLEDGED', 'RESOLVED']).optional(),
    /** A workspace membership id, or null to unassign. */
    assigneeMembershipId: z.uuid().nullable().optional(),
  })
  .strict()
  .refine((v) => v.status !== undefined || v.assigneeMembershipId !== undefined, {
    message: 'Change the status or the assignee',
  });
export type UpdateSecurityAlertInput = z.input<typeof updateSecurityAlertInputSchema>;

export const detectionRuleSchema = z.object({
  key: alertTypeSchema,
  title: z.string(),
  description: z.string(),
  enabled: z.boolean(),
  threshold: z.number().int(),
  windowMinutes: z.number().int(),
  severity: alertSeveritySchema,
  /** False while the built in defaults apply. */
  customized: z.boolean(),
});
export type DetectionRule = z.infer<typeof detectionRuleSchema>;

export const detectionRuleListSchema = z.object({ items: z.array(detectionRuleSchema) });
export type DetectionRuleList = z.infer<typeof detectionRuleListSchema>;

export const updateDetectionRuleInputSchema = z
  .object({
    enabled: z.boolean(),
    threshold: z
      .number()
      .int()
      .min(DETECTION_RULE_LIMITS.minThreshold)
      .max(DETECTION_RULE_LIMITS.maxThreshold),
    windowMinutes: z
      .number()
      .int()
      .min(DETECTION_RULE_LIMITS.minWindowMinutes)
      .max(DETECTION_RULE_LIMITS.maxWindowMinutes),
    severity: alertSeveritySchema,
  })
  .strict();
export type UpdateDetectionRuleInput = z.input<typeof updateDetectionRuleInputSchema>;

export const securitySummaryQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(90).default(7),
});
export type SecuritySummaryQuery = z.input<typeof securitySummaryQuerySchema>;

const dayCount = z.object({ day: z.string(), count: z.number().int() });

export const securitySummarySchema = z.object({
  days: z.number().int(),
  /** Workspace wide, like the audit log that `audit:read` opens. */
  denied: z.array(dayCount),
  reveals: z.array(dayCount),
  exports: z.array(dayCount),
  /** Limited to environments the caller can see. */
  rotationFailures: z.array(dayCount),
  alerts: z.object({
    open: z.number().int(),
    acknowledged: z.number().int(),
    resolved: z.number().int(),
    bySeverity: z.record(alertSeveritySchema, z.number().int()),
  }),
  generatedAt: timestamp,
});
export type SecuritySummary = z.infer<typeof securitySummarySchema>;
