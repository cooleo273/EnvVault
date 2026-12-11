/**
 * Credential lifecycle: what EnvVault knows about when a credential ends and
 * how a rotation moves. Shared by the API (the only place it is enforced), the
 * database checks that mirror it, and the web app (display).
 */

const DAY_MS = 86_400_000;

/** Derived from the expiry date alone. UNKNOWN means nobody told EnvVault when the credential ends. */
export const LIFECYCLE_HEALTH = ['ACTIVE', 'EXPIRING_SOON', 'EXPIRED', 'UNKNOWN'] as const;
export type LifecycleHealth = (typeof LIFECYCLE_HEALTH)[number];

/** Stored facts about rotation work, independent of any date. */
export const LIFECYCLE_WORKFLOW = [
  'IDLE',
  'ROTATION_PENDING',
  'ROTATING',
  'VALIDATION_FAILED',
  'ROTATION_FAILED',
  'REVOKED',
] as const;
export type LifecycleWorkflow = (typeof LIFECYCLE_WORKFLOW)[number];

export const LIFECYCLE_STATUSES = [
  'ACTIVE',
  'EXPIRING_SOON',
  'EXPIRED',
  'ROTATION_PENDING',
  'ROTATING',
  'VALIDATION_FAILED',
  'ROTATION_FAILED',
  'REVOKED',
  'UNKNOWN',
] as const;
export type LifecycleStatus = (typeof LIFECYCLE_STATUSES)[number];

export const CREDENTIAL_CATEGORIES = [
  'API_KEY',
  'ACCESS_TOKEN',
  'DATABASE',
  'PASSWORD',
  'CERTIFICATE',
  'SIGNING_KEY',
  'WEBHOOK_SECRET',
  'OTHER',
] as const;
export type CredentialCategory = (typeof CREDENTIAL_CATEGORIES)[number];

/** MANUAL: a person supplies the replacement. MANAGED: a provider adapter creates it. */
export const ROTATION_MODES = ['MANUAL', 'MANAGED'] as const;
export type RotationMode = (typeof ROTATION_MODES)[number];

/** Where an expiry date came from. Only these two exist: EnvVault never derives one. */
export const EXPIRY_SOURCES = ['MANUAL', 'PROVIDER'] as const;
export type ExpirySource = (typeof EXPIRY_SOURCES)[number];

export const VALIDATION_STATUSES = [
  'VALID',
  'INVALID',
  'EXPIRED',
  'INSUFFICIENT_SCOPE',
  'UNVERIFIABLE',
  'ERROR',
] as const;
export type ValidationStatus = (typeof VALIDATION_STATUSES)[number];

export const LIFECYCLE_DEFAULTS = {
  warningDays: [30, 14, 7, 1],
  maxWarningThresholds: 8,
  maxNotifyUsers: 10,
  maxSyncTargets: 10,
  maxAttempts: 5,
  /** A rotation waits this long for its synchronisation jobs before reporting them incomplete. */
  syncWaitMinutes: 30,
  rotationRequestTtlDays: 7,
  escalateAfterHours: 24,
  /** Automatic rotation ahead of a known expiry starts this many days before it. */
  autoRotateLeadDays: 7,
  /** Finished rotations and resolved alerts are kept this long. */
  historyRetentionDays: 365,
} as const;

export interface ExpiryInput {
  expiresAt: Date | null;
  warningDays: readonly number[];
}

/**
 * Health from the recorded expiry only. A missing date is UNKNOWN, never
 * ACTIVE: the age of an EnvVault record says nothing about the credential a
 * provider issued.
 */
export function lifecycleHealth(input: ExpiryInput, now: Date): LifecycleHealth {
  if (!input.expiresAt) return 'UNKNOWN';
  const remaining = input.expiresAt.getTime() - now.getTime();
  if (remaining <= 0) return 'EXPIRED';
  const widest = Math.max(0, ...input.warningDays);
  return remaining <= widest * DAY_MS ? 'EXPIRING_SOON' : 'ACTIVE';
}

/** Work in progress and failures outrank dates; a date outranks nothing being known. */
export function lifecycleStatus(
  health: LifecycleHealth,
  workflow: LifecycleWorkflow,
): LifecycleStatus {
  return workflow === 'IDLE' ? health : workflow;
}

/**
 * Warning thresholds reached and not yet announced for this expiry, widest
 * first. Past the expiry there is nothing left to warn about.
 */
export function dueWarnings(
  input: ExpiryInput & { warned: readonly number[] },
  now: Date,
): number[] {
  if (!input.expiresAt) return [];
  const remaining = input.expiresAt.getTime() - now.getTime();
  if (remaining <= 0) return [];
  return [...new Set(input.warningDays)]
    .filter((days) => remaining <= days * DAY_MS && !input.warned.includes(days))
    .sort((a, b) => b - a);
}

/** The rotation after `from`. Null without an interval: nothing is scheduled by default. */
export function nextRotationAfter(from: Date, intervalDays: number | null): Date | null {
  return intervalDays === null ? null : new Date(from.getTime() + intervalDays * DAY_MS);
}

/**
 * An elapsed interval means a rotation is due by policy. It is not evidence
 * that the credential stopped working, so it never becomes EXPIRED.
 */
export function isRotationDue(nextRotationAt: Date | null, now: Date): boolean {
  return nextRotationAt !== null && nextRotationAt.getTime() <= now.getTime();
}

/* ---------------------------------------------------------------- rotations */

export const ROTATION_STATUSES = [
  'AWAITING_APPROVAL',
  'QUEUED',
  'RUNNING',
  'RETRY_SCHEDULED',
  /** Parked on purpose: synchronisation jobs still running, or a grace period before revocation. */
  'WAITING',
  'SUCCEEDED',
  /** The new value is stored and current, but something after that did not finish. */
  'PARTIAL',
  'FAILED',
  'CANCELLED',
  /** The provider may or may not have acted. A person has to look before anything is repeated. */
  'NEEDS_ATTENTION',
] as const;
export type RotationStatus = (typeof ROTATION_STATUSES)[number];

/** In order. A rotation only ever moves forward through these. */
export const ROTATION_STEPS = [
  'AUTHORIZE',
  'CREATE',
  'VALIDATE',
  'STORE',
  'SYNC',
  'ACTIVATE',
  'REVOKE',
  'COMPLETE',
] as const;
export type RotationStep = (typeof ROTATION_STEPS)[number];

export const ROTATION_TRIGGERS = ['MANUAL', 'SCHEDULED', 'EXPIRING', 'RETRY'] as const;
export type RotationTrigger = (typeof ROTATION_TRIGGERS)[number];

export const ROTATION_TRANSITIONS: Readonly<Record<RotationStatus, readonly RotationStatus[]>> = {
  AWAITING_APPROVAL: ['QUEUED', 'CANCELLED'],
  QUEUED: ['RUNNING', 'CANCELLED'],
  RUNNING: [
    'SUCCEEDED',
    'PARTIAL',
    'FAILED',
    'CANCELLED',
    'RETRY_SCHEDULED',
    'WAITING',
    'NEEDS_ATTENTION',
  ],
  RETRY_SCHEDULED: ['RUNNING', 'CANCELLED', 'FAILED'],
  WAITING: ['RUNNING', 'PARTIAL'],
  // Only what is left after the stored value can be attempted again.
  PARTIAL: ['QUEUED'],
  SUCCEEDED: [],
  FAILED: [],
  CANCELLED: [],
  NEEDS_ATTENTION: ['FAILED'],
};

export function canTransitionRotation(from: RotationStatus, to: RotationStatus): boolean {
  return ROTATION_TRANSITIONS[from].includes(to);
}

/** States that hold the one rotation slot of a credential. */
export const ACTIVE_ROTATION_STATUSES: ReadonlySet<RotationStatus> = new Set([
  'AWAITING_APPROVAL',
  'QUEUED',
  'RUNNING',
  'RETRY_SCHEDULED',
  'WAITING',
  'NEEDS_ATTENTION',
]);

export function isActiveRotation(status: RotationStatus): boolean {
  return ACTIVE_ROTATION_STATUSES.has(status);
}

export function rotationStepIndex(step: RotationStep): number {
  return ROTATION_STEPS.indexOf(step);
}

/**
 * Cancelling is offered until the replacement becomes the stored value. From
 * then on other systems may already read it, and stopping would leave them
 * split between two credentials.
 */
export function isRotationCancellable(status: RotationStatus, step: RotationStep): boolean {
  if (status === 'AWAITING_APPROVAL' || status === 'QUEUED' || status === 'RETRY_SCHEDULED') {
    return rotationStepIndex(step) < rotationStepIndex('STORE');
  }
  return status === 'RUNNING' && rotationStepIndex(step) < rotationStepIndex('STORE');
}

/** Exponential, capped at one hour. `attempt` counts from 1. */
export function rotationBackoffMs(attempt: number): number {
  return Math.min(3_600_000, 30_000 * 2 ** Math.max(0, attempt - 1));
}

/** What a credential's workflow state is, from its policy and its latest rotations. */
export function lifecycleWorkflow(input: {
  revoked: boolean;
  active: RotationStatus | null;
  lastFinished: { status: RotationStatus; errorCode: string | null } | null;
}): LifecycleWorkflow {
  if (input.revoked) return 'REVOKED';
  if (input.active === 'AWAITING_APPROVAL') return 'ROTATION_PENDING';
  if (input.active === 'NEEDS_ATTENTION') return 'ROTATION_FAILED';
  if (input.active) return 'ROTATING';
  if (input.lastFinished?.status === 'FAILED') {
    return input.lastFinished.errorCode === 'ROTATION_VALIDATION_FAILED'
      ? 'VALIDATION_FAILED'
      : 'ROTATION_FAILED';
  }
  return 'IDLE';
}

/* ------------------------------------------------------- security monitoring */

export const ALERT_SEVERITIES = ['INFO', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];

/**
 * SIGNAL: a pattern crossed a threshold, which proves nothing by itself.
 * EVENT: something that did happen (a rotation failed, a date passed).
 */
export const ALERT_KINDS = ['SIGNAL', 'EVENT'] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

export const ALERT_STATUSES = ['OPEN', 'ACKNOWLEDGED', 'RESOLVED'] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];

export const ALERT_TYPES = [
  'credential.expiring',
  'credential.expired',
  'rotation.failed',
  'rotation.validation_failed',
  'rotation.revocation_failed',
  'rotation.sync_incomplete',
  'rotation.needs_attention',
  'access.excessive_reveals',
  'access.repeated_denials',
  'access.large_exports',
  'auth.repeated_failures',
  'machine.token_failures',
  'permissions.rapid_changes',
  'environment.protection_changed',
  'integration.repeated_failures',
  'encryption.provider_unavailable',
  'encryption.key_access_denied',
  'encryption.key_change_pending',
] as const;
export type AlertType = (typeof ALERT_TYPES)[number];

export interface DetectionRuleDefinition {
  key: AlertType;
  title: string;
  description: string;
  /** Audit actions counted. */
  actions: readonly string[];
  /** Counted only with these outcomes; any when empty. */
  outcomes: readonly ('SUCCESS' | 'DENIED' | 'FAILURE')[];
  /** Events are grouped per actor, and per environment when the events carry one. */
  perEnvironment: boolean;
  threshold: number;
  windowMinutes: number;
  severity: AlertSeverity;
}

/**
 * Built in detection rules with their defaults. Each one counts audit events
 * of one actor in a bounded window. A match is a reason to look, not a
 * finding: every alert these produce is a SIGNAL.
 */
export const DETECTION_RULES: readonly DetectionRuleDefinition[] = [
  {
    key: 'access.excessive_reveals',
    title: 'Many values revealed',
    description: 'One person revealed many values in one environment in a short time.',
    actions: ['secret.revealed', 'secret.version_revealed', 'secret.bulk_read'],
    outcomes: ['SUCCESS'],
    perEnvironment: true,
    threshold: 30,
    windowMinutes: 10,
    severity: 'MEDIUM',
  },
  {
    key: 'access.repeated_denials',
    title: 'Repeated denied access',
    description: 'One person was refused access to secrets or routes many times.',
    actions: ['secret.access_denied', 'authz.denied', 'lifecycle.access_denied'],
    outcomes: [],
    perEnvironment: false,
    threshold: 15,
    windowMinutes: 15,
    severity: 'MEDIUM',
  },
  {
    key: 'access.large_exports',
    title: 'Repeated exports',
    description: 'One person exported an environment several times in a short time.',
    actions: ['secret.exported', 'integration.values_exported'],
    outcomes: ['SUCCESS'],
    perEnvironment: true,
    threshold: 5,
    windowMinutes: 60,
    severity: 'HIGH',
  },
  {
    key: 'auth.repeated_failures',
    title: 'Repeated sign in or confirmation failures',
    description: 'Password confirmations or rate limits were hit repeatedly by one person.',
    actions: ['auth.step_up.failed', 'security.rate_limited', 'auth.cli_refresh_reused'],
    outcomes: [],
    perEnvironment: false,
    threshold: 5,
    windowMinutes: 15,
    severity: 'HIGH',
  },
  {
    key: 'machine.token_failures',
    title: 'Machine token failures',
    description: 'One machine identity failed to authenticate or was refused many times.',
    actions: [
      'machine.authentication_failed',
      'machine.token_rejected',
      'machine.access_denied',
      'service_credential.refused',
    ],
    outcomes: [],
    perEnvironment: false,
    threshold: 10,
    windowMinutes: 15,
    severity: 'HIGH',
  },
  {
    key: 'permissions.rapid_changes',
    title: 'Many permission changes',
    description: 'One person changed roles, memberships or environment grants many times.',
    actions: [
      'member.role_changed',
      'project.member_added',
      'project.member_role_changed',
      'environment.access_granted',
      'temporary_access.granted',
    ],
    outcomes: ['SUCCESS'],
    perEnvironment: false,
    threshold: 10,
    windowMinutes: 30,
    severity: 'MEDIUM',
  },
  {
    key: 'environment.protection_changed',
    title: 'Protection removed or changed',
    description: 'Protection of an environment was removed or its settings changed.',
    actions: ['environment.unprotected', 'environment.protection_updated'],
    outcomes: ['SUCCESS'],
    perEnvironment: true,
    threshold: 1,
    windowMinutes: 60,
    severity: 'HIGH',
  },
  {
    key: 'integration.repeated_failures',
    title: 'Repeated integration refusals',
    description: 'Synchronisations of one environment were refused or recovered repeatedly.',
    actions: [
      'integration.sync_refused',
      'integration.sync_recovered',
      'integration.approval_refused',
    ],
    outcomes: [],
    perEnvironment: true,
    threshold: 5,
    windowMinutes: 60,
    severity: 'LOW',
  },
];

/**
 * Key provider failures are facts, not signals, so they are not detection
 * rules: nobody tunes them and they are counted per workspace, not per actor.
 * Each failed read or write records one of these audit actions.
 */
export const ENCRYPTION_ALERTS = {
  windowMinutes: 5,
  unavailable: {
    type: 'encryption.provider_unavailable',
    action: 'encryption.provider_unavailable',
    threshold: 3,
    severity: 'HIGH',
    title: 'The key provider is not answering',
  },
  denied: {
    type: 'encryption.key_access_denied',
    action: 'encryption.key_access_denied',
    threshold: 1,
    severity: 'CRITICAL',
    title: 'The key provider refused access to the workspace key',
  },
  /** A key change that nobody else could decide is waiting out its delay. */
  pending: {
    type: 'encryption.key_change_pending',
    action: 'change_request.delay_started',
    threshold: 1,
    severity: 'CRITICAL',
    title: 'A change of the workspace key will run after a delay unless it is cancelled',
  },
} as const;

/** Who is told about alerts on the workspace key: the people who can change it. */
export const ENCRYPTION_ALERT_PERMISSION = 'workspace_key:manage';

export const DETECTION_RULE_LIMITS = {
  minWindowMinutes: 1,
  maxWindowMinutes: 1440,
  minThreshold: 1,
  maxThreshold: 10_000,
} as const;

/** The window an event time falls in, so one window yields one alert however often it is evaluated. */
export function detectionBucket(at: Date, windowMinutes: number): number {
  return Math.floor(at.getTime() / (windowMinutes * 60_000));
}
