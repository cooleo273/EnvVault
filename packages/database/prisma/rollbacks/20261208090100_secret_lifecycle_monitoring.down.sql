-- Reverses 20261208090100_secret_lifecycle_monitoring, and leaves the enum value
-- of 20261208090000 in place, unused (PostgreSQL cannot drop enum values).
-- Review before running, with the API stopped. Rotation history, alerts,
-- detection rule settings and environment lifecycle defaults are dropped, and
-- policies lose every Phase 7 column, including recorded expiry dates. Secret
-- versions written by rotations stay: they are ordinary versions. A rotation
-- that is running when this is applied leaves its provider wherever it was, so
-- finish or cancel rotations first. Policies without an interval are removed,
-- because the earlier schema requires one.
-- Afterwards remove both migrations' rows from _prisma_migrations.

BEGIN;

UPDATE "change_requests" SET "status" = 'CANCELLED', "closed_at" = COALESCE("closed_at", CURRENT_TIMESTAMP)
WHERE "kind"::text = 'SECRET_ROTATION' AND "status"::text IN ('DRAFT', 'PENDING_REVIEW', 'APPROVED');

DROP TABLE "security_alerts";
DROP FUNCTION "envvault_check_security_alert_transition"();
DROP TABLE "security_detection_rules";
DROP TABLE "credential_rotation_attempts";
DROP TABLE "credential_rotations";
DROP FUNCTION "envvault_check_credential_rotation_transition"();
DROP TABLE "environment_lifecycle_defaults";

DELETE FROM "secret_rotation_policies" WHERE "interval_days" IS NULL;
DROP INDEX "secret_rotation_policies_expires_at_idx";
DROP INDEX "secret_rotation_policies_owner_user_id_idx";
DROP INDEX "secret_rotation_policies_updated_by_id_idx";
ALTER TABLE "secret_rotation_policies"
  DROP CONSTRAINT "secret_rotation_policies_expiry_source_chk",
  DROP CONSTRAINT "secret_rotation_policies_warning_days_chk",
  DROP CONSTRAINT "secret_rotation_policies_warned_days_chk",
  DROP CONSTRAINT "secret_rotation_policies_grace_chk",
  DROP CONSTRAINT "secret_rotation_policies_escalate_chk",
  DROP CONSTRAINT "secret_rotation_policies_auto_rotate_chk",
  DROP CONSTRAINT "secret_rotation_policies_provider_chk",
  DROP CONSTRAINT "secret_rotation_policies_provider_config_chk",
  DROP CONSTRAINT "secret_rotation_policies_recipients_chk",
  DROP CONSTRAINT "secret_rotation_policies_owner_fkey",
  DROP CONSTRAINT "secret_rotation_policies_updated_by_fkey",
  DROP COLUMN "auto_rotate",
  DROP COLUMN "category",
  DROP COLUMN "escalate_after_hours",
  DROP COLUMN "expired_notified_at",
  DROP COLUMN "expires_at",
  DROP COLUMN "expiry_source",
  DROP COLUMN "external_credential_id",
  DROP COLUMN "grace_hours",
  DROP COLUMN "mode",
  DROP COLUMN "notify_user_ids",
  DROP COLUMN "owner_team",
  DROP COLUMN "owner_user_id",
  DROP COLUMN "paused_at",
  DROP COLUMN "provider",
  DROP COLUMN "provider_config",
  DROP COLUMN "require_approval",
  DROP COLUMN "revoked_at",
  DROP COLUMN "sync_mapping_ids",
  DROP COLUMN "updated_by_id",
  DROP COLUMN "verification_status",
  DROP COLUMN "verified_at",
  DROP COLUMN "warned_days",
  DROP COLUMN "warning_days",
  ALTER COLUMN "interval_days" SET NOT NULL;

DROP TYPE "CredentialCategory";
DROP TYPE "CredentialRotationMode";
DROP TYPE "CredentialExpirySource";
DROP TYPE "CredentialValidationStatus";
DROP TYPE "CredentialRotationStatus";
DROP TYPE "CredentialRotationStep";
DROP TYPE "CredentialRotationTrigger";
DROP TYPE "CredentialRotationAttemptStatus";
DROP TYPE "SecurityAlertSeverity";
DROP TYPE "SecurityAlertKind";
DROP TYPE "SecurityAlertStatus";

COMMIT;
