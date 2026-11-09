-- Reverses 20261029090100_integration_automation and leaves the enum values of
-- 20261029090000 in place, unused (PostgreSQL cannot drop enum values). Review
-- before running, with the API stopped. Rules, approvals, attempts, health history
-- and notification preferences are dropped; variables already written to providers
-- stay there. Jobs in a 5C status become FAILED or CANCELLED so 5B can read them.
-- Afterwards remove both migrations' rows from _prisma_migrations.

BEGIN;

DROP TRIGGER "integration_sync_jobs_transition" ON "integration_sync_jobs";
DROP TRIGGER "integration_sync_jobs_identity_immutable" ON "integration_sync_jobs";
DROP FUNCTION "envvault_check_sync_job_transition"();

ALTER TABLE "integration_sync_jobs"
  DROP CONSTRAINT "integration_sync_jobs_lease_chk",
  DROP CONSTRAINT "integration_sync_jobs_attempts_chk",
  DROP CONSTRAINT "integration_sync_jobs_idempotency_chk",
  DROP CONSTRAINT "integration_sync_jobs_snapshot_chk";

UPDATE "integration_sync_jobs" SET "status" = 'CANCELLED', "finished_at" = CURRENT_TIMESTAMP
WHERE "status"::text IN ('AWAITING_APPROVAL', 'RETRY_SCHEDULED', 'QUEUED', 'RUNNING');
UPDATE "integration_sync_jobs" SET "status" = 'FAILED' WHERE "status"::text = 'DEAD_LETTERED';
UPDATE "integration_sync_jobs" SET "trigger" = 'MANUAL' WHERE "trigger"::text = 'RECONCILIATION';

DROP TABLE "integration_approval_decisions";
DROP FUNCTION "envvault_reject_integration_self_approval"();
DROP TABLE "integration_approvals";
DROP FUNCTION "envvault_check_integration_approval"();
DROP TABLE "integration_sync_attempts";
DROP TABLE "integration_health_checks";
DROP TABLE "notification_preferences";

DROP INDEX "integration_sync_jobs_active_key";
DROP INDEX "integration_sync_jobs_running_key";
DROP INDEX "integration_sync_jobs_claim_idx";
DROP INDEX "integration_sync_jobs_lease_idx";
DROP INDEX "integration_sync_jobs_workspace_id_id_key";
DROP INDEX "integration_sync_jobs_workspace_id_project_id_created_at_idx";
DROP INDEX "integration_sync_jobs_mapping_id_idx";
DROP INDEX "integration_sync_jobs_requested_by_id_idx";
DROP INDEX "integration_sync_jobs_workspace_id_idempotency_key_key";
CREATE UNIQUE INDEX "integration_sync_jobs_active_key" ON "integration_sync_jobs" ("mapping_id")
  WHERE "status" IN ('QUEUED', 'RUNNING') AND "mapping_id" IS NOT NULL;

ALTER TABLE "integration_sync_jobs"
  DROP CONSTRAINT "integration_sync_jobs_rule_fkey",
  DROP CONSTRAINT "integration_sync_jobs_retry_of_fkey",
  DROP COLUMN "plan_snapshot",
  DROP COLUMN "idempotency_key",
  DROP COLUMN "rule_id",
  DROP COLUMN "retry_of_job_id",
  DROP COLUMN "reason",
  DROP COLUMN "overwrite",
  DROP COLUMN "remove_managed",
  DROP COLUMN "max_attempts",
  DROP COLUMN "lease_owner",
  DROP COLUMN "lease_expires_at",
  DROP COLUMN "heartbeat_at",
  DROP COLUMN "cancel_requested_at";

DROP TABLE "integration_automation_rules";
DROP INDEX "integration_mappings_connection_id_key";

ALTER TABLE "integration_environment_mappings"
  DROP CONSTRAINT "integration_mappings_drift_chk",
  DROP COLUMN "last_drift_checked_at",
  DROP COLUMN "drift_summary";
ALTER TABLE "integration_connections"
  DROP CONSTRAINT "integration_connections_health_failures_chk",
  DROP COLUMN "health_status",
  DROP COLUMN "health_failures",
  DROP COLUMN "next_health_check_at";

DROP INDEX "notifications_recipient_id_dedupe_key_key";
DROP INDEX "notifications_created_at_idx";
ALTER TABLE "notifications" DROP COLUMN "dedupe_key";

DROP TYPE "IntegrationApprovalStatus";
DROP TYPE "IntegrationApprovalKind";
DROP TYPE "AutomationFailurePolicy";
DROP TYPE "AutomationTrigger";
DROP TYPE "IntegrationHealthStatus";
DROP TYPE "SyncAttemptStatus";

COMMIT;
