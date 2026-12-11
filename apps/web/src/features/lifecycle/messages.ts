import { API_ERROR_MESSAGES } from '@/features/workspaces/messages';

Object.assign(API_ERROR_MESSAGES, {
  LIFECYCLE_POLICY_REQUIRED: 'This credential has no lifecycle policy yet. Create one first.',
  ROTATION_PROVIDER_INVALID:
    'The rotation provider or one of its settings was refused. Check the provider and its settings.',
  ROTATION_IN_PROGRESS:
    'A rotation of this credential is already under way. Wait for it to finish or cancel it.',
  ROTATION_VALUE_REQUIRED: 'Enter the replacement value for this credential.',
  ROTATION_VALUE_NOT_ALLOWED:
    'A managed credential gets its replacement from the provider. A value cannot be supplied.',
  ROTATION_PLAN_REQUIRED:
    'This provider replaces the credential in place. Confirm the expected downtime to continue.',
  ROTATION_NOT_AUTHORIZED:
    'You are not allowed to synchronise one of the targets. Remove it and try again.',
  ROTATION_NOT_CANCELLABLE:
    'This rotation can no longer be cancelled: the new value is already stored.',
  ROTATION_NOT_RETRYABLE: 'This rotation cannot be retried in its current state.',
  ROTATION_ACKNOWLEDGEMENT_REQUIRED:
    'Check the provider first, then confirm that you did before retrying.',
  ROTATION_TARGET_INVALID:
    'One of the synchronisation targets does not belong to this environment or no longer exists.',
  ROTATION_PAUSED: 'The rotation schedule of this credential is paused.',
  ALERT_ALREADY_RESOLVED: 'This alert is already resolved.',
  ALERT_ASSIGNEE_INVALID: 'Choose an active member of this workspace.',
});
