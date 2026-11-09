import { z } from 'zod';
import { paginatedSchema, paginationQuerySchema } from './projects.js';

/**
 * In app notifications. Email is not offered: EMAIL_PROVIDER has no working
 * value yet, so a preference for it would promise something nothing delivers.
 */

export const NOTIFICATION_CATEGORIES = [
  'integration_failures',
  'integration_approvals',
  'integration_health',
] as const;
export const notificationCategorySchema = z.enum(NOTIFICATION_CATEGORIES);
export type NotificationCategory = z.infer<typeof notificationCategorySchema>;

export const NOTIFICATION_TYPES = {
  connectionAuthFailed: 'integration.connection_auth_failed',
  syncFailed: 'integration.sync_failed',
  repeatedFailures: 'integration.repeated_failures',
  deadLettered: 'integration.job_dead_lettered',
  approvalRequired: 'integration.approval_required',
  approvalGranted: 'integration.approval_granted',
  approvalDenied: 'integration.approval_denied',
  integrationDisabled: 'integration.disabled',
  reconciliationFailed: 'integration.reconciliation_failed',
  driftDetected: 'integration.drift_detected',
} as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[keyof typeof NOTIFICATION_TYPES];

export const NOTIFICATION_CATEGORY_OF: Record<NotificationType, NotificationCategory> = {
  [NOTIFICATION_TYPES.connectionAuthFailed]: 'integration_health',
  [NOTIFICATION_TYPES.syncFailed]: 'integration_failures',
  [NOTIFICATION_TYPES.repeatedFailures]: 'integration_failures',
  [NOTIFICATION_TYPES.deadLettered]: 'integration_failures',
  [NOTIFICATION_TYPES.approvalRequired]: 'integration_approvals',
  [NOTIFICATION_TYPES.approvalGranted]: 'integration_approvals',
  [NOTIFICATION_TYPES.approvalDenied]: 'integration_approvals',
  [NOTIFICATION_TYPES.integrationDisabled]: 'integration_health',
  [NOTIFICATION_TYPES.reconciliationFailed]: 'integration_failures',
  [NOTIFICATION_TYPES.driftDetected]: 'integration_health',
};

export const notificationSchema = z.object({
  id: z.uuid(),
  type: z.string(),
  title: z.string(),
  body: z.string().nullable(),
  workspaceId: z.uuid().nullable(),
  /** A path inside the app, when the notification has a place to open. */
  link: z.string().nullable(),
  readAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type Notification = z.infer<typeof notificationSchema>;

export const notificationListSchema = paginatedSchema(notificationSchema).extend({
  unread: z.number().int(),
});
export type NotificationList = z.infer<typeof notificationListSchema>;

export const notificationQuerySchema = paginationQuerySchema.extend({
  unreadOnly: z.stringbool().default(false),
});
export type NotificationQuery = z.input<typeof notificationQuerySchema>;

export const notificationPreferenceSchema = z.object({
  category: notificationCategorySchema,
  inApp: z.boolean(),
});
export type NotificationPreference = z.infer<typeof notificationPreferenceSchema>;

export const notificationPreferenceListSchema = z.object({
  items: z.array(notificationPreferenceSchema),
});
export type NotificationPreferenceList = z.infer<typeof notificationPreferenceListSchema>;

export const updateNotificationPreferencesInputSchema = z
  .object({ items: z.array(notificationPreferenceSchema).min(1).max(20) })
  .strict();
export type UpdateNotificationPreferencesInput = z.input<
  typeof updateNotificationPreferencesInputSchema
>;
