import {
  ALERT_KINDS,
  ALERT_SEVERITIES,
  ALERT_STATUSES,
  ALERT_TYPES,
  type AlertKind,
  type AlertSeverity,
  type AlertStatus,
  type AlertType,
  type CredentialCategory,
  LIFECYCLE_STATUSES,
  type LifecyclePolicy,
  type LifecycleQuery,
  type LifecycleStatus,
  type ProviderConfig,
  type Rotation,
  ROTATION_STEPS,
  type RotationProviderInfo,
  type RotationStatus,
  type RotationStep,
  type RotationTargetResult,
  type RotationTrigger,
  type SecurityAlert,
  type SecurityAlertQuery,
  type SecuritySummary,
  type ValidationStatus,
} from '@envvault/shared';
import type { Tone } from '@/design/tokens';

const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Labelled {
  label: string;
  tone: Tone;
}

/** UNKNOWN is worded as a missing fact, so nobody reads it as a healthy credential. */
export const LIFECYCLE_STATUS: Record<LifecycleStatus, Labelled> = {
  ACTIVE: { label: 'Active', tone: 'lifecycle-active' },
  EXPIRING_SOON: { label: 'Expiring soon', tone: 'lifecycle-expiring' },
  EXPIRED: { label: 'Expired', tone: 'lifecycle-expired' },
  ROTATION_PENDING: { label: 'Rotation awaiting approval', tone: 'lifecycle-expiring' },
  ROTATING: { label: 'Rotating', tone: 'lifecycle-rotating' },
  VALIDATION_FAILED: { label: 'Validation failed', tone: 'lifecycle-failed' },
  ROTATION_FAILED: { label: 'Rotation failed', tone: 'lifecycle-failed' },
  REVOKED: { label: 'Revoked', tone: 'lifecycle-inactive' },
  UNKNOWN: { label: 'Unknown expiry', tone: 'lifecycle-inactive' },
};

export const ROTATION_STATUS: Record<RotationStatus, Labelled> = {
  AWAITING_APPROVAL: { label: 'Awaiting approval', tone: 'warning' },
  QUEUED: { label: 'Queued', tone: 'neutral' },
  RUNNING: { label: 'Running', tone: 'info' },
  RETRY_SCHEDULED: { label: 'Retry scheduled', tone: 'warning' },
  WAITING: { label: 'Waiting', tone: 'info' },
  SUCCEEDED: { label: 'Succeeded', tone: 'success' },
  PARTIAL: { label: 'Partly completed', tone: 'warning' },
  FAILED: { label: 'Failed', tone: 'danger' },
  CANCELLED: { label: 'Cancelled', tone: 'neutral' },
  NEEDS_ATTENTION: { label: 'Needs attention', tone: 'danger' },
};

const IN_PROGRESS: ReadonlySet<RotationStatus> = new Set([
  'AWAITING_APPROVAL',
  'QUEUED',
  'RUNNING',
  'RETRY_SCHEDULED',
  'WAITING',
]);

/** Whether the page should keep asking the server for news about this rotation. */
export function isRotationMoving(status: RotationStatus): boolean {
  return IN_PROGRESS.has(status);
}

export const ROTATION_STEP_LABELS: Record<RotationStep, string> = {
  AUTHORIZE: 'Authorize',
  CREATE: 'Create the replacement',
  VALIDATE: 'Validate the replacement',
  STORE: 'Store as a new version',
  SYNC: 'Synchronise targets',
  ACTIVATE: 'Activate the replacement',
  REVOKE: 'Revoke the previous credential',
  COMPLETE: 'Complete',
};

export type StepState = 'done' | 'current' | 'failed' | 'pending';

export const STEP_STATE: Record<StepState, Labelled> = {
  done: { label: 'Done', tone: 'success' },
  current: { label: 'In progress', tone: 'info' },
  failed: { label: 'Stopped here', tone: 'danger' },
  pending: { label: 'Not reached', tone: 'neutral' },
};

/**
 * The eight steps with their state. `step` is where the rotation stands, so
 * everything before it happened; what the step itself shows depends on
 * whether the rotation is still moving, stopped there, or was cancelled.
 */
export function stepTimeline(
  rotation: Pick<Rotation, 'status' | 'step'>,
): { step: RotationStep; label: string; state: StepState }[] {
  const at = ROTATION_STEPS.indexOf(rotation.step);
  return ROTATION_STEPS.map((step, index) => {
    let state: StepState;
    if (rotation.status === 'SUCCEEDED' || index < at) state = 'done';
    else if (index > at || rotation.status === 'CANCELLED') state = 'pending';
    else state = isRotationMoving(rotation.status) ? 'current' : 'failed';
    return { step, label: ROTATION_STEP_LABELS[step], state };
  });
}

export const TRIGGER_LABELS: Record<RotationTrigger, string> = {
  MANUAL: 'Requested by a person',
  SCHEDULED: 'Rotation schedule',
  EXPIRING: 'Approaching expiry',
  RETRY: 'Retry of an earlier rotation',
};

export const VALIDATION_STATUS: Record<ValidationStatus, Labelled> = {
  VALID: { label: 'Valid', tone: 'success' },
  INVALID: { label: 'Invalid', tone: 'danger' },
  EXPIRED: { label: 'Expired', tone: 'danger' },
  INSUFFICIENT_SCOPE: { label: 'Insufficient scope', tone: 'warning' },
  UNVERIFIABLE: { label: 'Cannot be verified', tone: 'neutral' },
  ERROR: { label: 'Check failed', tone: 'danger' },
};

export const CATEGORY_LABELS: Record<CredentialCategory, string> = {
  API_KEY: 'API key',
  ACCESS_TOKEN: 'Access token',
  DATABASE: 'Database credential',
  PASSWORD: 'Password',
  CERTIFICATE: 'Certificate',
  SIGNING_KEY: 'Signing key',
  WEBHOOK_SECRET: 'Webhook secret',
  OTHER: 'Other',
};

/**
 * SYNCED only says the provider took the write. Whether running applications
 * read the new value is a separate fact, reported by `adoption`.
 */
export function targetResultLabel(
  result: Pick<RotationTargetResult, 'status' | 'adoption'>,
): Labelled {
  switch (result.status) {
    case 'SYNCED':
      return result.adoption === 'VERIFIED'
        ? { label: 'Accepted by the provider and verified in use', tone: 'success' }
        : { label: 'Accepted by the provider', tone: 'success' };
    case 'PENDING':
      return { label: 'Pending', tone: 'neutral' };
    case 'AWAITING_APPROVAL':
      return { label: 'Awaiting approval', tone: 'warning' };
    case 'FAILED':
      return { label: 'Failed', tone: 'danger' };
    case 'REFUSED':
      return { label: 'Refused', tone: 'danger' };
    case 'TIMED_OUT':
      return { label: 'Timed out', tone: 'danger' };
  }
}

/** What a PARTIAL rotation finished and what it left open, as plain sentences. */
export function partialSummary(
  rotation: Pick<Rotation, 'mode' | 'newVersion' | 'external' | 'targets' | 'errorCode'>,
): { done: string[]; notDone: string[] } {
  const done: string[] = [];
  const notDone: string[] = [];
  done.push(
    rotation.newVersion === null
      ? 'The new value is stored and is the current version.'
      : `The new value is stored as version ${String(rotation.newVersion)} and is the current version.`,
  );
  for (const target of rotation.targets) {
    if (target.status === 'SYNCED') {
      done.push(`${target.target}: ${targetResultLabel(target).label.toLowerCase()}.`);
    } else {
      notDone.push(
        `${target.target} was not synchronised (${targetResultLabel(target).label.toLowerCase()}).`,
      );
    }
  }
  if (rotation.mode === 'MANAGED') {
    if (rotation.external.activated) done.push('The provider confirmed the replacement is active.');
    else notDone.push('The provider did not confirm that the replacement is active.');
    if (rotation.external.previousRevoked) {
      done.push('The provider confirmed the previous credential is revoked.');
    } else {
      notDone.push(
        'The previous credential was not confirmed revoked. It may still work at the provider.',
      );
    }
  }
  return { done, notDone };
}

/** Whole days until `expiresAt`, rounded up. Negative once it has passed. */
export function daysLeft(expiresAt: string, now: Date): number {
  return Math.ceil((new Date(expiresAt).getTime() - now.getTime()) / DAY_MS);
}

/** Null (nobody recorded an expiry) is never turned into a date or a guess. */
export function formatDaysLeft(expiresAt: string | null, now: Date): string {
  if (expiresAt === null) return 'Unknown';
  const remaining = new Date(expiresAt).getTime() - now.getTime();
  if (remaining <= 0) {
    const ago = Math.floor(-remaining / DAY_MS);
    if (ago === 0) return 'Expired today';
    return `Expired ${String(ago)} ${ago === 1 ? 'day' : 'days'} ago`;
  }
  if (remaining < DAY_MS) return 'Less than a day left';
  const days = daysLeft(expiresAt, now);
  return `${String(days)} ${days === 1 ? 'day' : 'days'} left`;
}

const DATE = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' });

export function day(iso: string | null): string {
  return iso ? DATE.format(new Date(iso)) : 'Not set';
}

/** `2026-12-31` from a date input is the start of that day in UTC. */
export function dateInputToIso(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function isoToDateInput(iso: string | null): string {
  return iso ? iso.slice(0, 10) : '';
}

/**
 * "30, 14, 7" as thresholds. Empty means inherit (null); anything that is not
 * a list of whole days from 1 to 365 is rejected.
 */
export function parseWarningDays(text: string): number[] | null | 'invalid' {
  const parts = text
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const days: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return 'invalid';
    const value = Number(part);
    if (value < 1 || value > 365) return 'invalid';
    days.push(value);
  }
  return [...new Set(days)].sort((a, b) => b - a);
}

const WARNING_SOURCE: Record<LifecyclePolicy['effective']['warningDaysSource'], string> = {
  POLICY: 'set on this credential',
  ENVIRONMENT: 'inherited from the environment',
  DEFAULT: 'built in default',
};

const INTERVAL_SOURCE: Record<LifecyclePolicy['effective']['rotationIntervalSource'], string> = {
  POLICY: 'set on this credential',
  ENVIRONMENT: 'inherited from the environment',
  NONE: 'not set anywhere',
};

const APPROVAL_SOURCE: Record<LifecyclePolicy['effective']['approvalSources'][number], string> = {
  POLICY: 'this policy asks for it',
  ENVIRONMENT: 'the environment defaults ask for it',
  REVIEW: 'the environment asks for reviewers on every change',
};

/** The values that apply after inheritance, each with where it came from. */
export function effectivePolicyRows(
  effective: LifecyclePolicy['effective'],
): { name: string; value: string; source: string }[] {
  return [
    {
      name: 'Expiry warnings',
      value: `${effective.warningDays.join(', ')} days before expiry`,
      source: WARNING_SOURCE[effective.warningDaysSource],
    },
    {
      name: 'Rotation interval',
      value:
        effective.rotationIntervalDays === null
          ? 'No interval'
          : `Every ${String(effective.rotationIntervalDays)} ${effective.rotationIntervalDays === 1 ? 'day' : 'days'}`,
      source: INTERVAL_SOURCE[effective.rotationIntervalSource],
    },
    {
      name: 'Approval before rotation',
      value: effective.requireApproval ? 'Required' : 'Not required',
      source: effective.requireApproval
        ? effective.approvalSources.map((s) => APPROVAL_SOURCE[s]).join('; ') || 'required'
        : 'nothing asks for it',
    },
  ];
}

export function providerLabel(
  policy: Pick<LifecyclePolicy, 'mode' | 'provider'> | null,
  providers: readonly Pick<RotationProviderInfo, 'key' | 'name'>[] = [],
): string {
  if (!policy) return 'No policy';
  if (policy.mode === 'MANUAL') return 'Manual';
  return providers.find((p) => p.key === policy.provider)?.name ?? policy.provider ?? 'Managed';
}

/** Form text per setting to the typed config a provider expects. Blank settings are left out. */
export function buildProviderConfig(
  settings: RotationProviderInfo['settings'],
  values: Readonly<Record<string, string>>,
): ProviderConfig {
  const config: ProviderConfig = {};
  for (const setting of settings) {
    const raw = (values[setting.key] ?? '').trim();
    if (raw === '') continue;
    if (setting.type === 'number') {
      const value = Number(raw);
      if (Number.isFinite(value)) config[setting.key] = value;
    } else if (setting.type === 'boolean') config[setting.key] = raw === 'true';
    else config[setting.key] = raw;
  }
  return config;
}

/* ------------------------------------------------------------ URL filters */

type Params = Record<string, string | string[] | undefined>;

const one = (value: string | string[] | undefined) =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

function page(value: string | undefined): number {
  return Math.min(10_000, Math.max(1, Number.parseInt(value ?? '1', 10) || 1));
}

/**
 * Lifecycle dashboard filters from the URL. Anything unrecognised is dropped
 * instead of being sent on, so a hand edited URL cannot produce an API error.
 */
export function lifecycleQueryFromParams(params: Params, pageSize = 20): LifecycleQuery {
  const status = LIFECYCLE_STATUSES.find((s) => s === one(params.status));
  const projectId = one(params.projectId);
  const environmentId = one(params.environmentId);
  const provider = one(params.provider)?.slice(0, 40);
  const q = one(params.q)?.slice(0, 100);
  return {
    page: page(one(params.page)),
    pageSize,
    ...(status ? { status } : {}),
    ...(projectId && UUID.test(projectId) ? { projectId } : {}),
    ...(environmentId && UUID.test(environmentId) ? { environmentId } : {}),
    ...(provider ? { provider } : {}),
    ...(q ? { q } : {}),
    managedOnly: one(params.unmanaged) === '1' ? 'false' : 'true',
  };
}

export const SUMMARY_DAY_CHOICES = [7, 30, 90] as const;

export function summaryDaysFromParams(params: Params): (typeof SUMMARY_DAY_CHOICES)[number] {
  const days = Number(one(params.days));
  return SUMMARY_DAY_CHOICES.find((choice) => choice === days) ?? 7;
}

export function alertQueryFromParams(params: Params, pageSize = 20): SecurityAlertQuery {
  const status = ALERT_STATUSES.find((s) => s === one(params.status));
  const severity = ALERT_SEVERITIES.find((s) => s === one(params.severity));
  const kind = ALERT_KINDS.find((k) => k === one(params.kind));
  const type = ALERT_TYPES.find((t) => t === one(params.type));
  return {
    page: page(one(params.page)),
    pageSize,
    ...(status ? { status } : {}),
    ...(severity ? { severity } : {}),
    ...(kind ? { kind } : {}),
    ...(type ? { type } : {}),
    ...(one(params.mine) === '1' ? { assignedToMe: 'true' } : {}),
  };
}

export function alertIdFromParams(params: Params): string | undefined {
  const id = one(params.alert);
  return id && UUID.test(id) ? id : undefined;
}

/* ----------------------------------------------------------------- alerts */

export const ALERT_SEVERITY: Record<AlertSeverity, Labelled> = {
  INFO: { label: 'Info', tone: 'severity-info' },
  LOW: { label: 'Low', tone: 'severity-low' },
  MEDIUM: { label: 'Medium', tone: 'severity-medium' },
  HIGH: { label: 'High', tone: 'severity-high' },
  CRITICAL: { label: 'Critical', tone: 'severity-critical' },
};

export const ALERT_STATUS: Record<AlertStatus, Labelled> = {
  OPEN: { label: 'Open', tone: 'warning' },
  ACKNOWLEDGED: { label: 'Acknowledged', tone: 'info' },
  RESOLVED: { label: 'Resolved', tone: 'success' },
};

export const ALERT_KIND_LABELS: Record<AlertKind, string> = {
  SIGNAL: 'Signal',
  EVENT: 'Event',
};

/** A signal is a count that crossed a threshold. The wording must not read as a finding. */
export function alertKindExplanation(kind: AlertKind): string {
  return kind === 'SIGNAL'
    ? 'A pattern crossed a threshold. This is a reason to look, not proof that anything is wrong.'
    : 'Something that happened and was recorded.';
}

export const ALERT_TYPE_LABELS: Record<AlertType, string> = {
  'credential.expiring': 'Credential expiring',
  'credential.expired': 'Credential expired',
  'rotation.failed': 'Rotation failed',
  'rotation.validation_failed': 'Rotation validation failed',
  'rotation.revocation_failed': 'Old credential not revoked',
  'rotation.sync_incomplete': 'Synchronisation incomplete',
  'rotation.needs_attention': 'Rotation needs attention',
  'access.excessive_reveals': 'Many values revealed',
  'access.repeated_denials': 'Repeated denied access',
  'access.large_exports': 'Repeated exports',
  'auth.repeated_failures': 'Repeated confirmation failures',
  'machine.token_failures': 'Machine token failures',
  'permissions.rapid_changes': 'Many permission changes',
  'environment.protection_changed': 'Protection changed',
  'integration.repeated_failures': 'Repeated integration refusals',
  'encryption.provider_unavailable': 'Key provider not answering',
  'encryption.key_access_denied': 'Key access refused',
  'encryption.key_change_pending': 'Key change waiting',
};

function minutes(value: number): string {
  if (value % 1440 === 0) return `${String(value / 1440)} ${value === 1440 ? 'day' : 'days'}`;
  if (value % 60 === 0) return `${String(value / 60)} ${value === 60 ? 'hour' : 'hours'}`;
  return `${String(value)} ${value === 1 ? 'minute' : 'minutes'}`;
}

export function formatWindow(windowMinutes: number): string {
  return minutes(windowMinutes);
}

/** The facts an alert carries, in reading order. Absent ones are left out. */
export function alertFacts(detail: SecurityAlert['detail']): { name: string; value: string }[] {
  const facts: { name: string; value: string }[] = [];
  if (detail.count !== null) facts.push({ name: 'Events counted', value: String(detail.count) });
  if (detail.threshold !== null) facts.push({ name: 'Threshold', value: String(detail.threshold) });
  if (detail.windowMinutes !== null) {
    facts.push({ name: 'Window', value: minutes(detail.windowMinutes) });
  }
  if (detail.secretKey !== null) facts.push({ name: 'Credential', value: detail.secretKey });
  if (detail.errorCode !== null) facts.push({ name: 'Error code', value: detail.errorCode });
  if (detail.daysLeft !== null) facts.push({ name: 'Days left', value: String(detail.daysLeft) });
  if (detail.serviceIdentityId !== null) {
    facts.push({ name: 'Actor', value: 'A machine identity' });
  }
  return facts;
}

export type SeriesKey = 'denied' | 'reveals' | 'exports' | 'rotationFailures';

export const SERIES: readonly { key: SeriesKey; title: string }[] = [
  { key: 'denied', title: 'Denied access' },
  { key: 'reveals', title: 'Values revealed' },
  { key: 'exports', title: 'Exports' },
  { key: 'rotationFailures', title: 'Rotation failures' },
];

/** Days that have a count, newest first, with each bar as a share of the busiest day. */
export function seriesRows(series: SecuritySummary[SeriesKey]): {
  total: number;
  rows: { day: string; count: number; percent: number }[];
} {
  const rows = series.filter((point) => point.count > 0);
  const max = Math.max(0, ...rows.map((point) => point.count));
  return {
    total: rows.reduce((sum, point) => sum + point.count, 0),
    rows: rows
      .toSorted((a, b) => b.day.localeCompare(a.day))
      .map((point) => ({
        day: point.day,
        count: point.count,
        percent: max === 0 ? 0 : Math.round((point.count / max) * 100),
      })),
  };
}

export function credentialHref(
  workspaceId: string,
  projectId: string,
  environmentId: string,
  secretId: string,
): string {
  return `/workspaces/${workspaceId}/projects/${projectId}/environments/${environmentId}/lifecycle/${secretId}`;
}

export function rotationHref(
  workspaceId: string,
  projectId: string,
  environmentId: string,
  rotationId: string,
): string {
  return `/workspaces/${workspaceId}/projects/${projectId}/environments/${environmentId}/rotations/${rotationId}`;
}
