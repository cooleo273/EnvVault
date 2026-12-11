/**
 * Typed counterparts of the CSS design tokens in `app/globals.css`.
 * Components use these types for variant props so every status, density and
 * size maps to an existing token instead of an ad-hoc value.
 */

/**
 * Color of the browser chrome around the page. A meta tag cannot read a CSS
 * variable, so these repeat `--background`; contrast.test.ts fails if they drift.
 */
// eslint-disable-next-line envvault/no-hardcoded-colors
export const THEME_COLORS = { light: '#fcfdfd', dark: '#0b0c0e' } as const;

/** Semantic status roles; each maps to `--status-<role>` (+ `-subtle`, `-border`). */
export const STATUS_TONES = ['success', 'warning', 'danger', 'info', 'neutral'] as const;
export type StatusTone = (typeof STATUS_TONES)[number];

/**
 * Named states; each maps to `--<state>` (+ `-subtle`, `-border`) in globals.css,
 * which points it at a status role. A component names the state, never the role.
 */
export const STATE_TONES = [
  'protected',
  'severity-info',
  'severity-low',
  'severity-medium',
  'severity-high',
  'severity-critical',
  'lifecycle-active',
  'lifecycle-expiring',
  'lifecycle-expired',
  'lifecycle-rotating',
  'lifecycle-failed',
  'lifecycle-inactive',
  'drift-added',
  'drift-removed',
  'drift-modified',
  'drift-unchanged',
] as const;
export type StateTone = (typeof STATE_TONES)[number];

export type Tone = StatusTone | StateTone;

/** Table row density; each maps to `--spacing-row-<density>`. */
export const TABLE_DENSITIES = ['compact', 'default', 'comfortable'] as const;
export type TableDensity = (typeof TABLE_DENSITIES)[number];

export const TABLE_DENSITY_LABELS: Record<TableDensity, string> = {
  compact: 'Compact',
  default: 'Default',
  comfortable: 'Comfortable',
};

/** Tailwind classes per status tone (tokens only, no raw colours). */
export const STATUS_TONE_CLASSES: Record<Tone, { badge: string; dot: string; icon: string }> = {
  success: {
    badge: 'border-success-border bg-success-subtle text-success',
    dot: 'bg-success',
    icon: 'text-success',
  },
  warning: {
    badge: 'border-warning-border bg-warning-subtle text-warning',
    dot: 'bg-warning',
    icon: 'text-warning',
  },
  danger: {
    badge: 'border-danger-border bg-danger-subtle text-danger',
    dot: 'bg-danger',
    icon: 'text-danger',
  },
  info: {
    badge: 'border-info-border bg-info-subtle text-info',
    dot: 'bg-info',
    icon: 'text-info',
  },
  neutral: {
    badge: 'border-neutral-border bg-neutral-subtle text-neutral',
    dot: 'bg-neutral',
    icon: 'text-neutral',
  },
  protected: {
    badge: 'border-protected-border bg-protected-subtle text-protected',
    dot: 'bg-protected',
    icon: 'text-protected',
  },
  'severity-info': {
    badge: 'border-severity-info-border bg-severity-info-subtle text-severity-info',
    dot: 'bg-severity-info',
    icon: 'text-severity-info',
  },
  'severity-low': {
    badge: 'border-severity-low-border bg-severity-low-subtle text-severity-low',
    dot: 'bg-severity-low',
    icon: 'text-severity-low',
  },
  'severity-medium': {
    badge: 'border-severity-medium-border bg-severity-medium-subtle text-severity-medium',
    dot: 'bg-severity-medium',
    icon: 'text-severity-medium',
  },
  'severity-high': {
    badge: 'border-severity-high-border bg-severity-high-subtle text-severity-high',
    dot: 'bg-severity-high',
    icon: 'text-severity-high',
  },
  'severity-critical': {
    badge: 'border-severity-critical-border bg-severity-critical-subtle text-severity-critical',
    dot: 'bg-severity-critical',
    icon: 'text-severity-critical-subtle',
  },
  'lifecycle-active': {
    badge: 'border-lifecycle-active-border bg-lifecycle-active-subtle text-lifecycle-active',
    dot: 'bg-lifecycle-active',
    icon: 'text-lifecycle-active',
  },
  'lifecycle-expiring': {
    badge: 'border-lifecycle-expiring-border bg-lifecycle-expiring-subtle text-lifecycle-expiring',
    dot: 'bg-lifecycle-expiring',
    icon: 'text-lifecycle-expiring',
  },
  'lifecycle-expired': {
    badge: 'border-lifecycle-expired-border bg-lifecycle-expired-subtle text-lifecycle-expired',
    dot: 'bg-lifecycle-expired',
    icon: 'text-lifecycle-expired',
  },
  'lifecycle-rotating': {
    badge: 'border-lifecycle-rotating-border bg-lifecycle-rotating-subtle text-lifecycle-rotating',
    dot: 'bg-lifecycle-rotating',
    icon: 'text-lifecycle-rotating',
  },
  'lifecycle-failed': {
    badge: 'border-lifecycle-failed-border bg-lifecycle-failed-subtle text-lifecycle-failed',
    dot: 'bg-lifecycle-failed',
    icon: 'text-lifecycle-failed',
  },
  'lifecycle-inactive': {
    badge: 'border-lifecycle-inactive-border bg-lifecycle-inactive-subtle text-lifecycle-inactive',
    dot: 'bg-lifecycle-inactive',
    icon: 'text-lifecycle-inactive',
  },
  'drift-added': {
    badge: 'border-drift-added-border bg-drift-added-subtle text-drift-added',
    dot: 'bg-drift-added',
    icon: 'text-drift-added',
  },
  'drift-removed': {
    badge: 'border-drift-removed-border bg-drift-removed-subtle text-drift-removed',
    dot: 'bg-drift-removed',
    icon: 'text-drift-removed',
  },
  'drift-modified': {
    badge: 'border-drift-modified-border bg-drift-modified-subtle text-drift-modified',
    dot: 'bg-drift-modified',
    icon: 'text-drift-modified',
  },
  'drift-unchanged': {
    badge: 'border-drift-unchanged-border bg-drift-unchanged-subtle text-drift-unchanged',
    dot: 'bg-drift-unchanged',
    icon: 'text-drift-unchanged',
  },
};

/**
 * Type scale (documented here, applied with Tailwind utilities):
 * - Page title:     text-xl font-semibold tracking-tight
 * - Section title:  text-sm font-semibold
 * - Content:        text-sm (14 px). Body, table cells, descriptions, field help,
 *                   errors and values a person reads or edits.
 * - Metadata:       text-xs (12 px) text-muted-foreground. Timestamps, ids, slugs,
 *                   counts, column headers and field labels. Never a sentence a
 *                   person needs in order to act.
 * - Badges:         text-2xs font-medium
 * - Identifiers:    font-mono (keys, slugs, permission names)
 */
export const TYPE_SCALE = {
  pageTitle: 'text-xl font-semibold tracking-tight',
  sectionTitle: 'text-sm font-semibold',
  body: 'text-sm',
  caption: 'text-xs text-muted-foreground',
  badge: 'text-2xs font-medium',
} as const;
