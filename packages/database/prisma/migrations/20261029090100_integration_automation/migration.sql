-- Phase 5C, part 2 of 2: durable sync jobs, attempts, automation rules, approvals,
-- connection health and notification deduplication.
--
-- Review notes
-- - Additive. integration_connections, integration_sync_jobs, the mappings and
--   notifications gain columns with defaults or NULL; existing rows stay. Four
--   tables are new, plus the notification preferences.
-- - Jobs left QUEUED or RUNNING by Phase 5B belong to a process that no longer
--   exists and hold no lease, so they are marked FAILED with code STALE (what
--   5B's own sweep would have done) rather than being picked up by a worker.
-- - Finished 5B jobs get one attempt row each, so their history reads the same
--   as new jobs.
-- - integration_sync_jobs_active_key now covers every active status, and a new
--   partial unique index allows one RUNNING job per connection.
-- - A trigger enforces the status transitions of
--   packages/shared/src/domain/sync-job.ts.
-- - Separation of duties is enforced here as well as in the API: a decision by
--   the requester is refused by a trigger, and a policy approver cannot be the
--   rule's creator or last editor.
-- - No values or credentials are stored: plan snapshots, summaries and approval
--   summaries hold key names, version ids and provider ids only.
-- - Nothing outside the public schema is touched.
-- - Rollback: prisma/rollbacks/20261029090100_integration_automation.down.sql.

BEGIN;

UPDATE "integration_sync_jobs"
SET "status" = 'FAILED',
    "started_at" = COALESCE("started_at", CURRENT_TIMESTAMP),
    "finished_at" = CURRENT_TIMESTAMP,
    "error_code" = 'STALE',
    "error_message" = 'The synchronisation did not finish and was abandoned'
WHERE "status" IN ('QUEUED', 'RUNNING');

-- CreateEnum
CREATE TYPE "SyncAttemptStatus" AS ENUM ('RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'LOST');
-- CreateEnum
CREATE TYPE "IntegrationHealthStatus" AS ENUM ('ACTIVE', 'DEGRADED', 'AUTH_EXPIRED', 'PERMISSION_DENIED', 'PROVIDER_UNAVAILABLE', 'DISABLED', 'UNKNOWN');
-- CreateEnum
CREATE TYPE "AutomationTrigger" AS ENUM ('MANUAL', 'SCHEDULE', 'SECRET_UPDATE', 'RECONCILIATION', 'HEALTH_CHECK');
-- CreateEnum
CREATE TYPE "AutomationFailurePolicy" AS ENUM ('PAUSE_RULE', 'KEEP_ENABLED');
-- CreateEnum
CREATE TYPE "IntegrationApprovalKind" AS ENUM ('SYNC_RUN', 'AUTOMATION_POLICY');
-- CreateEnum
CREATE TYPE "IntegrationApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'DENIED', 'CANCELLED', 'EXPIRED');
-- AlterTable
ALTER TABLE "integration_connections" ADD COLUMN     "health_failures" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "health_status" "IntegrationHealthStatus" NOT NULL DEFAULT 'UNKNOWN',
ADD COLUMN     "next_health_check_at" TIMESTAMPTZ(3);
-- AlterTable
ALTER TABLE "integration_sync_jobs" ADD COLUMN     "cancel_requested_at" TIMESTAMPTZ(3),
ADD COLUMN     "heartbeat_at" TIMESTAMPTZ(3),
ADD COLUMN     "idempotency_key" VARCHAR(128),
ADD COLUMN     "lease_expires_at" TIMESTAMPTZ(3),
ADD COLUMN     "lease_owner" VARCHAR(64),
ADD COLUMN     "max_attempts" INTEGER NOT NULL DEFAULT 5,
ADD COLUMN     "overwrite" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "plan_snapshot" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "reason" VARCHAR(200),
ADD COLUMN     "remove_managed" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "retry_of_job_id" UUID,
ADD COLUMN     "rule_id" UUID;
-- AlterTable
ALTER TABLE "integration_environment_mappings" ADD COLUMN     "drift_summary" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN     "last_drift_checked_at" TIMESTAMPTZ(3);
-- AlterTable
ALTER TABLE "notifications" ADD COLUMN     "dedupe_key" VARCHAR(200);
-- CreateTable
CREATE TABLE "integration_sync_attempts" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "sync_job_id" UUID NOT NULL,
    "number" INTEGER NOT NULL,
    "worker_id" VARCHAR(64) NOT NULL,
    "status" "SyncAttemptStatus" NOT NULL DEFAULT 'RUNNING',
    "in_flight_key" VARCHAR(256),
    "error_code" VARCHAR(64),
    "error_message" VARCHAR(1000),
    "counts" JSONB NOT NULL DEFAULT '{}',
    "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(3),
    CONSTRAINT "integration_sync_attempts_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "integration_automation_rules" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "integration_connection_id" UUID NOT NULL,
    "mapping_id" UUID,
    "name" VARCHAR(100) NOT NULL,
    "trigger" "AutomationTrigger" NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "interval_minutes" INTEGER,
    "failure_policy" "AutomationFailurePolicy" NOT NULL DEFAULT 'PAUSE_RULE',
    "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
    "paused_at" TIMESTAMPTZ(3),
    "paused_reason" VARCHAR(64),
    "last_evaluated_at" TIMESTAMPTZ(3),
    "next_evaluation_at" TIMESTAMPTZ(3),
    "last_job_id" UUID,
    "policy_hash" VARCHAR(64),
    "policy_approved_by_id" UUID,
    "policy_approved_at" TIMESTAMPTZ(3),
    "policy_expires_at" TIMESTAMPTZ(3),
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "integration_automation_rules_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "integration_approvals" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "integration_connection_id" UUID NOT NULL,
    "environment_id" UUID NOT NULL,
    "mapping_id" UUID,
    "kind" "IntegrationApprovalKind" NOT NULL,
    "status" "IntegrationApprovalStatus" NOT NULL DEFAULT 'PENDING',
    "sync_job_id" UUID,
    "rule_id" UUID,
    "subject_hash" VARCHAR(64),
    "target" VARCHAR(120),
    "summary" JSONB NOT NULL DEFAULT '{}',
    "required_approvals" INTEGER NOT NULL DEFAULT 1,
    "requested_by_id" UUID,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "decided_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "integration_approvals_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "integration_approval_decisions" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "approval_id" UUID NOT NULL,
    "reviewer_id" UUID NOT NULL,
    "decision" "ApprovalDecision" NOT NULL,
    "comment" VARCHAR(500),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "integration_approval_decisions_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "integration_health_checks" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "integration_connection_id" UUID NOT NULL,
    "status" "IntegrationHealthStatus" NOT NULL,
    "error_code" VARCHAR(64),
    "latency_ms" INTEGER,
    "trigger" VARCHAR(16) NOT NULL,
    "checked_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "integration_health_checks_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "notification_preferences" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "category" VARCHAR(50) NOT NULL,
    "in_app" BOOLEAN NOT NULL DEFAULT true,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE INDEX "integration_sync_attempts_workspace_id_idx" ON "integration_sync_attempts"("workspace_id");
-- CreateIndex
CREATE UNIQUE INDEX "integration_sync_attempts_sync_job_id_number_key" ON "integration_sync_attempts"("sync_job_id", "number");
-- CreateIndex
CREATE INDEX "integration_automation_rules_enabled_next_evaluation_at_idx" ON "integration_automation_rules"("enabled", "next_evaluation_at");
-- CreateIndex
CREATE INDEX "integration_automation_rules_integration_connection_id_idx" ON "integration_automation_rules"("integration_connection_id");
-- CreateIndex
CREATE INDEX "integration_automation_rules_mapping_id_idx" ON "integration_automation_rules"("mapping_id");
-- CreateIndex
CREATE INDEX "integration_automation_rules_created_by_id_idx" ON "integration_automation_rules"("created_by_id");
-- CreateIndex
CREATE INDEX "integration_automation_rules_updated_by_id_idx" ON "integration_automation_rules"("updated_by_id");
-- CreateIndex
CREATE INDEX "integration_automation_rules_policy_approved_by_id_idx" ON "integration_automation_rules"("policy_approved_by_id");
-- CreateIndex
CREATE UNIQUE INDEX "integration_automation_rules_workspace_id_id_key" ON "integration_automation_rules"("workspace_id", "id");
-- CreateIndex
CREATE UNIQUE INDEX "integration_automation_rules_workspace_id_project_id_name_key" ON "integration_automation_rules"("workspace_id", "project_id", "name");
-- CreateIndex
CREATE UNIQUE INDEX "integration_approvals_sync_job_id_key" ON "integration_approvals"("sync_job_id");
-- CreateIndex
CREATE INDEX "integration_approvals_workspace_id_project_id_status_idx" ON "integration_approvals"("workspace_id", "project_id", "status");
-- CreateIndex
CREATE INDEX "integration_approvals_status_expires_at_idx" ON "integration_approvals"("status", "expires_at");
-- CreateIndex
CREATE INDEX "integration_approvals_integration_connection_id_idx" ON "integration_approvals"("integration_connection_id");
-- CreateIndex
CREATE INDEX "integration_approvals_environment_id_idx" ON "integration_approvals"("environment_id");
-- CreateIndex
CREATE INDEX "integration_approvals_rule_id_idx" ON "integration_approvals"("rule_id");
-- CreateIndex
CREATE INDEX "integration_approvals_requested_by_id_idx" ON "integration_approvals"("requested_by_id");
-- CreateIndex
CREATE UNIQUE INDEX "integration_approvals_workspace_id_id_key" ON "integration_approvals"("workspace_id", "id");
-- CreateIndex
CREATE INDEX "integration_approval_decisions_reviewer_id_idx" ON "integration_approval_decisions"("reviewer_id");
-- CreateIndex
CREATE UNIQUE INDEX "integration_approval_decisions_approval_id_reviewer_id_key" ON "integration_approval_decisions"("approval_id", "reviewer_id");
-- CreateIndex
CREATE INDEX "integration_health_checks_integration_connection_id_checked_idx" ON "integration_health_checks"("integration_connection_id", "checked_at" DESC);
-- CreateIndex
CREATE INDEX "integration_health_checks_checked_at_idx" ON "integration_health_checks"("checked_at");
-- CreateIndex
CREATE UNIQUE INDEX "notification_preferences_user_id_category_key" ON "notification_preferences"("user_id", "category");
-- CreateIndex
CREATE INDEX "integration_connections_next_health_check_at_idx" ON "integration_connections"("next_health_check_at");
-- CreateIndex
CREATE INDEX "integration_sync_jobs_workspace_id_project_id_created_at_idx" ON "integration_sync_jobs"("workspace_id", "project_id", "created_at");
-- CreateIndex
CREATE INDEX "integration_sync_jobs_rule_id_idx" ON "integration_sync_jobs"("rule_id");
-- CreateIndex
CREATE INDEX "integration_sync_jobs_retry_of_job_id_idx" ON "integration_sync_jobs"("retry_of_job_id");
-- CreateIndex
CREATE INDEX "integration_sync_jobs_mapping_id_idx" ON "integration_sync_jobs"("mapping_id");
-- CreateIndex
CREATE INDEX "integration_sync_jobs_requested_by_id_idx" ON "integration_sync_jobs"("requested_by_id");
-- CreateIndex
CREATE UNIQUE INDEX "integration_sync_jobs_workspace_id_id_key" ON "integration_sync_jobs"("workspace_id", "id");
-- CreateIndex
CREATE UNIQUE INDEX "integration_sync_jobs_workspace_id_idempotency_key_key" ON "integration_sync_jobs"("workspace_id", "idempotency_key");
-- CreateIndex
CREATE UNIQUE INDEX "integration_mappings_connection_id_key" ON "integration_environment_mappings"("workspace_id", "integration_connection_id", "id");
-- CreateIndex
CREATE INDEX "notifications_created_at_idx" ON "notifications"("created_at");
-- CreateIndex
CREATE UNIQUE INDEX "notifications_recipient_id_dedupe_key_key" ON "notifications"("recipient_id", "dedupe_key");
-- AddForeignKey
ALTER TABLE "integration_sync_jobs" ADD CONSTRAINT "integration_sync_jobs_rule_fkey" FOREIGN KEY ("rule_id") REFERENCES "integration_automation_rules"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "integration_sync_jobs" ADD CONSTRAINT "integration_sync_jobs_retry_of_fkey" FOREIGN KEY ("retry_of_job_id") REFERENCES "integration_sync_jobs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "integration_sync_attempts" ADD CONSTRAINT "integration_sync_attempts_job_fkey" FOREIGN KEY ("workspace_id", "sync_job_id") REFERENCES "integration_sync_jobs"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "integration_automation_rules" ADD CONSTRAINT "integration_rules_connection_fkey" FOREIGN KEY ("workspace_id", "project_id", "integration_connection_id") REFERENCES "integration_connections"("workspace_id", "project_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "integration_automation_rules" ADD CONSTRAINT "integration_rules_mapping_fkey" FOREIGN KEY ("workspace_id", "integration_connection_id", "mapping_id") REFERENCES "integration_environment_mappings"("workspace_id", "integration_connection_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "integration_automation_rules" ADD CONSTRAINT "integration_automation_rules_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "integration_automation_rules" ADD CONSTRAINT "integration_automation_rules_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "integration_automation_rules" ADD CONSTRAINT "integration_automation_rules_policy_approved_by_id_fkey" FOREIGN KEY ("policy_approved_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "integration_approvals" ADD CONSTRAINT "integration_approvals_connection_fkey" FOREIGN KEY ("workspace_id", "project_id", "integration_connection_id") REFERENCES "integration_connections"("workspace_id", "project_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "integration_approvals" ADD CONSTRAINT "integration_approvals_environment_fkey" FOREIGN KEY ("workspace_id", "project_id", "environment_id") REFERENCES "environments"("workspace_id", "project_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "integration_approvals" ADD CONSTRAINT "integration_approvals_job_fkey" FOREIGN KEY ("sync_job_id") REFERENCES "integration_sync_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "integration_approvals" ADD CONSTRAINT "integration_approvals_rule_fkey" FOREIGN KEY ("rule_id") REFERENCES "integration_automation_rules"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "integration_approvals" ADD CONSTRAINT "integration_approvals_requested_by_id_fkey" FOREIGN KEY ("requested_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "integration_approval_decisions" ADD CONSTRAINT "integration_approval_decisions_approval_fkey" FOREIGN KEY ("workspace_id", "approval_id") REFERENCES "integration_approvals"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "integration_approval_decisions" ADD CONSTRAINT "integration_approval_decisions_reviewer_id_fkey" FOREIGN KEY ("reviewer_id") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "integration_health_checks" ADD CONSTRAINT "integration_health_checks_connection_fkey" FOREIGN KEY ("workspace_id", "integration_connection_id") REFERENCES "integration_connections"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Integrity rules Prisma cannot express.
INSERT INTO "integration_sync_attempts"
  ("id", "workspace_id", "sync_job_id", "number", "worker_id", "status", "error_code",
   "error_message", "counts", "started_at", "finished_at")
SELECT gen_random_uuid(), "workspace_id", "id", GREATEST("attempt", 1), 'phase-5b',
       ("status"::text)::"SyncAttemptStatus", "error_code", "error_message",
       COALESCE("summary"->'counts', '{}'::jsonb),
       COALESCE("started_at", "created_at"), COALESCE("finished_at", "updated_at")
FROM "integration_sync_jobs";

DROP INDEX "integration_sync_jobs_active_key";
CREATE UNIQUE INDEX "integration_sync_jobs_active_key" ON "integration_sync_jobs" ("mapping_id")
  WHERE "status" IN ('AWAITING_APPROVAL', 'QUEUED', 'RUNNING', 'RETRY_SCHEDULED')
    AND "mapping_id" IS NOT NULL;
CREATE UNIQUE INDEX "integration_sync_jobs_running_key" ON "integration_sync_jobs" ("integration_connection_id")
  WHERE "status" = 'RUNNING';
CREATE INDEX "integration_sync_jobs_claim_idx" ON "integration_sync_jobs" ("scheduled_at")
  WHERE "status" IN ('QUEUED', 'RETRY_SCHEDULED');
CREATE INDEX "integration_sync_jobs_lease_idx" ON "integration_sync_jobs" ("lease_expires_at")
  WHERE "status" = 'RUNNING';

ALTER TABLE "integration_sync_jobs"
  ADD CONSTRAINT "integration_sync_jobs_lease_chk" CHECK (
    ("status" = 'RUNNING') = ("lease_owner" IS NOT NULL)
    AND ("lease_owner" IS NULL) = ("lease_expires_at" IS NULL)
  ),
  ADD CONSTRAINT "integration_sync_jobs_attempts_chk" CHECK (
    "attempt" >= 0 AND "max_attempts" BETWEEN 1 AND 20
  ),
  ADD CONSTRAINT "integration_sync_jobs_idempotency_chk" CHECK (
    "idempotency_key" IS NULL OR "idempotency_key" ~ '^[A-Za-z0-9:_.-]{1,128}$'
  ),
  ADD CONSTRAINT "integration_sync_jobs_snapshot_chk" CHECK (
    jsonb_typeof("plan_snapshot") = 'array' AND pg_column_size("plan_snapshot") <= 262144
  );

CREATE FUNCTION "envvault_check_sync_job_transition"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."status" = OLD."status" THEN
    RETURN NEW;
  END IF;
  IF (OLD."status"::text, NEW."status"::text) NOT IN (
    ('AWAITING_APPROVAL', 'QUEUED'), ('AWAITING_APPROVAL', 'CANCELLED'),
    ('QUEUED', 'RUNNING'), ('QUEUED', 'CANCELLED'),
    ('RUNNING', 'AWAITING_APPROVAL'), ('RUNNING', 'SUCCEEDED'), ('RUNNING', 'PARTIAL'),
    ('RUNNING', 'FAILED'), ('RUNNING', 'RETRY_SCHEDULED'), ('RUNNING', 'CANCELLED'),
    ('RUNNING', 'DEAD_LETTERED'),
    ('RETRY_SCHEDULED', 'RUNNING'), ('RETRY_SCHEDULED', 'CANCELLED')
  ) THEN
    RAISE EXCEPTION 'a sync job cannot move from % to %', OLD."status", NEW."status"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "integration_sync_jobs_transition" BEFORE UPDATE OF "status" ON "integration_sync_jobs"
  FOR EACH ROW EXECUTE FUNCTION "envvault_check_sync_job_transition"();
CREATE TRIGGER "integration_sync_jobs_identity_immutable" BEFORE UPDATE ON "integration_sync_jobs"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'trigger', 'idempotency_key', 'created_at'
  );

ALTER TABLE "integration_sync_attempts"
  ADD CONSTRAINT "integration_sync_attempts_number_chk" CHECK ("number" >= 1),
  ADD CONSTRAINT "integration_sync_attempts_counts_chk" CHECK (
    jsonb_typeof("counts") = 'object' AND pg_column_size("counts") <= 4096
  );
CREATE TRIGGER "integration_sync_attempts_immutable" BEFORE UPDATE ON "integration_sync_attempts"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'workspace_id', 'sync_job_id', 'number', 'worker_id', 'started_at'
  );

ALTER TABLE "integration_connections"
  ADD CONSTRAINT "integration_connections_health_failures_chk" CHECK ("health_failures" >= 0);
ALTER TABLE "integration_environment_mappings"
  ADD CONSTRAINT "integration_mappings_drift_chk" CHECK (
    jsonb_typeof("drift_summary") = 'object' AND pg_column_size("drift_summary") <= 16384
  );

ALTER TABLE "integration_automation_rules"
  ADD CONSTRAINT "integration_rules_interval_chk" CHECK (
    ("trigger" IN ('SCHEDULE', 'RECONCILIATION', 'HEALTH_CHECK')) = ("interval_minutes" IS NOT NULL)
    AND ("interval_minutes" IS NULL OR "interval_minutes" BETWEEN 15 AND 43200)
  ),
  ADD CONSTRAINT "integration_rules_mapping_chk" CHECK (
    "trigger" = 'HEALTH_CHECK' OR "mapping_id" IS NOT NULL
  ),
  ADD CONSTRAINT "integration_rules_failures_chk" CHECK ("consecutive_failures" >= 0),
  ADD CONSTRAINT "integration_rules_policy_chk" CHECK (
    ("policy_hash" IS NULL) = ("policy_expires_at" IS NULL)
    AND ("policy_hash" IS NULL OR "policy_hash" ~ '^[0-9a-f]{64}$')
  ),
  ADD CONSTRAINT "integration_rules_policy_separation_chk" CHECK (
    "policy_approved_by_id" IS NULL OR (
      "policy_approved_by_id" IS DISTINCT FROM "created_by_id"
      AND "policy_approved_by_id" IS DISTINCT FROM "updated_by_id"
    )
  ),
  ADD CONSTRAINT "integration_rules_name_chk" CHECK (length(btrim("name")) > 0);
CREATE TRIGGER "integration_rules_immutable" BEFORE UPDATE ON "integration_automation_rules"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'workspace_id', 'project_id', 'integration_connection_id', 'mapping_id', 'trigger', 'created_at'
  );

ALTER TABLE "integration_approvals"
  ADD CONSTRAINT "integration_approvals_subject_chk" CHECK (
    (("kind" = 'SYNC_RUN') = ("sync_job_id" IS NOT NULL))
    AND (("kind" = 'AUTOMATION_POLICY') = ("rule_id" IS NOT NULL))
    AND ("subject_hash" IS NULL OR "subject_hash" ~ '^[0-9a-f]{64}$')
  ),
  ADD CONSTRAINT "integration_approvals_required_chk" CHECK ("required_approvals" BETWEEN 1 AND 10),
  ADD CONSTRAINT "integration_approvals_summary_chk" CHECK (
    jsonb_typeof("summary") = 'object' AND pg_column_size("summary") <= 16384
  );
CREATE UNIQUE INDEX "integration_approvals_open_rule_key" ON "integration_approvals" ("rule_id")
  WHERE "status" = 'PENDING' AND "rule_id" IS NOT NULL;
CREATE TRIGGER "integration_approvals_immutable" BEFORE UPDATE ON "integration_approvals"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'workspace_id', 'project_id', 'integration_connection_id', 'environment_id', 'kind',
    'sync_job_id', 'subject_hash', 'target', 'required_approvals', 'expires_at', 'created_at'
  );

CREATE FUNCTION "envvault_check_integration_approval"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."status" <> 'PENDING' AND NEW."status" <> OLD."status" THEN
    RAISE EXCEPTION 'a decided approval cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "integration_approvals_decided" BEFORE UPDATE OF "status" ON "integration_approvals"
  FOR EACH ROW EXECUTE FUNCTION "envvault_check_integration_approval"();

CREATE FUNCTION "envvault_reject_integration_self_approval"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "integration_approvals"
    WHERE "id" = NEW."approval_id" AND "requested_by_id" = NEW."reviewer_id"
  ) THEN
    RAISE EXCEPTION 'an approval cannot be decided by its requester'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "integration_approval_decisions_no_self" BEFORE INSERT ON "integration_approval_decisions"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_integration_self_approval"();
CREATE TRIGGER "integration_approval_decisions_immutable" BEFORE UPDATE ON "integration_approval_decisions"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'workspace_id', 'approval_id', 'reviewer_id', 'decision', 'created_at'
  );

ALTER TABLE "integration_health_checks"
  ADD CONSTRAINT "integration_health_checks_trigger_chk" CHECK ("trigger" IN ('manual', 'scheduled', 'rule')),
  ADD CONSTRAINT "integration_health_checks_latency_chk" CHECK ("latency_ms" IS NULL OR "latency_ms" >= 0);

ALTER TABLE "notification_preferences"
  ADD CONSTRAINT "notification_preferences_category_chk" CHECK ("category" ~ '^[a-z_]{1,50}$');

COMMIT;
