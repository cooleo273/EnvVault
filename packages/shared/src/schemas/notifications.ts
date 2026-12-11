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
  'change_requests',
  'temporary_access',
  'secret_sharing',
  'credential_lifecycle',
  'security_alerts',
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
  reviewAssigned: 'change_request.review_assigned',
  reviewRequested: 'change_request.review_requested',
  changeApproved: 'change_request.approved',
  changeRejected: 'change_request.rejected',
  changeExpired: 'change_request.expired',
  changeApplied: 'change_request.applied',
  changeFailed: 'change_request.failed',
  changeConflicted: 'change_request.conflicted',
  changeMentioned: 'change_request.mentioned',
  changeCommented: 'change_request.commented',
  accessGranted: 'temporary_access.granted',
  accessExpiring: 'temporary_access.expiring',
  accessRevoked: 'temporary_access.revoked',
  accessExpired: 'temporary_access.expired',
  secretShared: 'secret_share.created',
  shareRetrieved: 'secret_share.retrieved',
  shareExpired: 'secret_share.expired',
  credentialExpiring: 'credential.expiring',
  credentialExpired: 'credential.expired',
  rotationApprovalRequired: 'rotation.approval_required',
  rotationStarted: 'rotation.started',
  rotationCompleted: 'rotation.completed',
  rotationFailed: 'rotation.failed',
  rotationValidationFailed: 'rotation.validation_failed',
  rotationRevocationFailed: 'rotation.revocation_failed',
  rotationSyncIncomplete: 'rotation.sync_incomplete',
  securityAlert: 'security.alert',
  securityAlertEscalated: 'security.alert_escalated',
  securityAlertAssigned: 'security.alert_assigned',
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
  [NOTIFICATION_TYPES.reviewAssigned]: 'change_requests',
  [NOTIFICATION_TYPES.reviewRequested]: 'change_requests',
  [NOTIFICATION_TYPES.changeApproved]: 'change_requests',
  [NOTIFICATION_TYPES.changeRejected]: 'change_requests',
  [NOTIFICATION_TYPES.changeExpired]: 'change_requests',
  [NOTIFICATION_TYPES.changeApplied]: 'change_requests',
  [NOTIFICATION_TYPES.changeFailed]: 'change_requests',
  [NOTIFICATION_TYPES.changeConflicted]: 'change_requests',
  [NOTIFICATION_TYPES.changeMentioned]: 'change_requests',
  [NOTIFICATION_TYPES.changeCommented]: 'change_requests',
  [NOTIFICATION_TYPES.accessGranted]: 'temporary_access',
  [NOTIFICATION_TYPES.accessExpiring]: 'temporary_access',
  [NOTIFICATION_TYPES.accessRevoked]: 'temporary_access',
  [NOTIFICATION_TYPES.accessExpired]: 'temporary_access',
  [NOTIFICATION_TYPES.secretShared]: 'secret_sharing',
  [NOTIFICATION_TYPES.shareRetrieved]: 'secret_sharing',
  [NOTIFICATION_TYPES.shareExpired]: 'secret_sharing',
  [NOTIFICATION_TYPES.credentialExpiring]: 'credential_lifecycle',
  [NOTIFICATION_TYPES.credentialExpired]: 'credential_lifecycle',
  [NOTIFICATION_TYPES.rotationApprovalRequired]: 'credential_lifecycle',
  [NOTIFICATION_TYPES.rotationStarted]: 'credential_lifecycle',
  [NOTIFICATION_TYPES.rotationCompleted]: 'credential_lifecycle',
  [NOTIFICATION_TYPES.rotationFailed]: 'credential_lifecycle',
  [NOTIFICATION_TYPES.rotationValidationFailed]: 'credential_lifecycle',
  [NOTIFICATION_TYPES.rotationRevocationFailed]: 'credential_lifecycle',
  [NOTIFICATION_TYPES.rotationSyncIncomplete]: 'credential_lifecycle',
  [NOTIFICATION_TYPES.securityAlert]: 'security_alerts',
  [NOTIFICATION_TYPES.securityAlertEscalated]: 'security_alerts',
  [NOTIFICATION_TYPES.securityAlertAssigned]: 'security_alerts',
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
