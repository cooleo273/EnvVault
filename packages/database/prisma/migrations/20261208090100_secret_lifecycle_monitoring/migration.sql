-- Phase 7, part 2 of 2: credential lifecycle policies, rotations and security
-- alerts.
--
-- Review notes
-- - Additive. secret_rotation_policies (a Phase 1 table no code wrote to) gains
--   columns with defaults or NULL, and interval_days becomes nullable so a
--   policy can record an expiry without scheduling anything. Existing rows keep
--   their values and read as manual policies with automatic rotation off.
--   Five tables are new.
-- - No expiry is backfilled. expires_at stays NULL until a person or a provider
--   states one, and a CHECK ties it to its source.
-- - A rotation stores no plaintext. The replacement waits as an envelope sealed
--   for the version it will become, and a CHECK refuses a finished rotation
--   that still holds one.
-- - One rotation per credential at a time: a partial unique index over the
--   active statuses.
-- - Triggers enforce the status transitions of
--   packages/shared/src/domain/lifecycle.ts and refuse a step that moves
--   backwards.
-- - Automatic rotation defaults to off, and a CHECK allows it only for a
--   managed credential.
-- - Alerts keep counts, identifiers and codes. A resolved alert stays resolved.
-- - Nothing outside the public schema is touched.
-- - Rollback: prisma/rollbacks/20261208090100_secret_lifecycle_monitoring.down.sql.

BEGIN;

-- CreateEnum
CREATE TYPE "CredentialCategory" AS ENUM ('API_KEY', 'ACCESS_TOKEN', 'DATABASE', 'PASSWORD', 'CERTIFICATE', 'SIGNING_KEY', 'WEBHOOK_SECRET', 'OTHER');

-- CreateEnum
CREATE TYPE "CredentialRotationMode" AS ENUM ('MANUAL', 'MANAGED');

-- CreateEnum
CREATE TYPE "CredentialExpirySource" AS ENUM ('MANUAL', 'PROVIDER');

-- CreateEnum
CREATE TYPE "CredentialValidationStatus" AS ENUM ('VALID', 'INVALID', 'EXPIRED', 'INSUFFICIENT_SCOPE', 'UNVERIFIABLE', 'ERROR');

-- CreateEnum
CREATE TYPE "CredentialRotationStatus" AS ENUM ('AWAITING_APPROVAL', 'QUEUED', 'RUNNING', 'RETRY_SCHEDULED', 'WAITING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'NEEDS_ATTENTION');

-- CreateEnum
CREATE TYPE "CredentialRotationStep" AS ENUM ('AUTHORIZE', 'CREATE', 'VALIDATE', 'STORE', 'SYNC', 'ACTIVATE', 'REVOKE', 'COMPLETE');

-- CreateEnum
CREATE TYPE "CredentialRotationTrigger" AS ENUM ('MANUAL', 'SCHEDULED', 'EXPIRING', 'RETRY');

-- CreateEnum
CREATE TYPE "CredentialRotationAttemptStatus" AS ENUM ('RUNNING', 'SUCCEEDED', 'FAILED', 'ABANDONED');

-- CreateEnum
CREATE TYPE "SecurityAlertSeverity" AS ENUM ('INFO', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL');

-- CreateEnum
CREATE TYPE "SecurityAlertKind" AS ENUM ('SIGNAL', 'EVENT');

-- CreateEnum
CREATE TYPE "SecurityAlertStatus" AS ENUM ('OPEN', 'ACKNOWLEDGED', 'RESOLVED');

-- AlterTable
ALTER TABLE "secret_rotation_policies" ADD COLUMN     "auto_rotate" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "category" "CredentialCategory" NOT NULL DEFAULT 'OTHER',
ADD COLUMN     "escalate_after_hours" INTEGER,
ADD COLUMN     "expired_notified_at" TIMESTAMPTZ(3),
ADD COLUMN     "expires_at" TIMESTAMPTZ(3),
ADD COLUMN     "expiry_source" "CredentialExpirySource",
ADD COLUMN     "external_credential_id" VARCHAR(200),
ADD COLUMN     "grace_hours" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "mode" "CredentialRotationMode" NOT NULL DEFAULT 'MANUAL',
ADD COLUMN     "notify_user_ids" UUID[] DEFAULT ARRAY[]::UUID[],
ADD COLUMN     "owner_team" VARCHAR(100),
ADD COLUMN     "owner_user_id" UUID,
ADD COLUMN     "paused_at" TIMESTAMPTZ(3),
ADD COLUMN     "provider" VARCHAR(40),
ADD COLUMN     "provider_config" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN     "require_approval" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "revoked_at" TIMESTAMPTZ(3),
ADD COLUMN     "sync_mapping_ids" UUID[] DEFAULT ARRAY[]::UUID[],
ADD COLUMN     "updated_by_id" UUID,
ADD COLUMN     "verification_status" "CredentialValidationStatus",
ADD COLUMN     "verified_at" TIMESTAMPTZ(3),
ADD COLUMN     "warned_days" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
ADD COLUMN     "warning_days" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
ALTER COLUMN "interval_days" DROP NOT NULL;

-- CreateTable
CREATE TABLE "environment_lifecycle_defaults" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "environment_id" UUID NOT NULL,
    "warning_days" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "rotation_interval_days" INTEGER,
    "require_approval" BOOLEAN NOT NULL DEFAULT false,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "environment_lifecycle_defaults_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "credential_rotations" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "environment_id" UUID NOT NULL,
    "secret_id" UUID NOT NULL,
    "status" "CredentialRotationStatus" NOT NULL DEFAULT 'QUEUED',
    "step" "CredentialRotationStep" NOT NULL DEFAULT 'AUTHORIZE',
    "trigger" "CredentialRotationTrigger" NOT NULL,
    "mode" "CredentialRotationMode" NOT NULL,
    "provider" VARCHAR(40),
    "reason" VARCHAR(500),
    "requested_by_id" UUID,
    "change_request_id" UUID,
    "retry_of_id" UUID,
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 5,
    "scheduled_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "lease_owner" VARCHAR(64),
    "lease_expires_at" TIMESTAMPTZ(3),
    "heartbeat_at" TIMESTAMPTZ(3),
    "cancel_requested_at" TIMESTAMPTZ(3),
    "idempotency_key" VARCHAR(128),
    "previous_version_id" UUID,
    "previous_version_number" INTEGER,
    "new_version_id" UUID,
    "new_version_number" INTEGER,
    "staged_version_id" UUID,
    "ciphertext" BYTEA,
    "iv" BYTEA,
    "auth_tag" BYTEA,
    "encrypted_data_key" BYTEA,
    "algorithm" "EncryptionAlgorithm",
    "envelope_version" INTEGER,
    "encryption_key_id" UUID,
    "kms_key_version" VARCHAR(255),
    "replacement_expires_at" TIMESTAMPTZ(3),
    "validation_status" "CredentialValidationStatus",
    "external_state" JSONB NOT NULL DEFAULT '{}',
    "sync_mapping_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "targets" JSONB NOT NULL DEFAULT '[]',
    "accept_downtime" BOOLEAN NOT NULL DEFAULT false,
    "waiting_for" VARCHAR(16),
    "error_code" VARCHAR(64),
    "error_message" VARCHAR(1000),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "credential_rotations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "credential_rotation_attempts" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "rotation_id" UUID NOT NULL,
    "number" INTEGER NOT NULL,
    "worker_id" VARCHAR(64) NOT NULL,
    "status" "CredentialRotationAttemptStatus" NOT NULL DEFAULT 'RUNNING',
    "step" "CredentialRotationStep" NOT NULL DEFAULT 'AUTHORIZE',
    "in_flight_step" "CredentialRotationStep",
    "error_code" VARCHAR(64),
    "error_message" VARCHAR(1000),
    "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(3),

    CONSTRAINT "credential_rotation_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "security_detection_rules" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "key" VARCHAR(64) NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "threshold" INTEGER NOT NULL,
    "window_minutes" INTEGER NOT NULL,
    "severity" "SecurityAlertSeverity" NOT NULL,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "security_detection_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "security_alerts" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "type" VARCHAR(64) NOT NULL,
    "kind" "SecurityAlertKind" NOT NULL,
    "severity" "SecurityAlertSeverity" NOT NULL,
    "status" "SecurityAlertStatus" NOT NULL DEFAULT 'OPEN',
    "title" VARCHAR(200) NOT NULL,
    "detail" JSONB NOT NULL DEFAULT '{}',
    "dedupe_key" VARCHAR(200) NOT NULL,
    "project_id" UUID,
    "environment_id" UUID,
    "secret_id" UUID,
    "rotation_id" UUID,
    "subject_user_id" UUID,
    "assignee_id" UUID,
    "acknowledged_by_id" UUID,
    "acknowledged_at" TIMESTAMPTZ(3),
    "resolved_by_id" UUID,
    "resolved_at" TIMESTAMPTZ(3),
    "escalated_at" TIMESTAMPTZ(3),
    "occurrences" INTEGER NOT NULL DEFAULT 1,
    "first_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "security_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "environment_lifecycle_defaults_environment_id_key" ON "environment_lifecycle_defaults"("environment_id");

-- CreateIndex
CREATE INDEX "environment_lifecycle_defaults_updated_by_id_idx" ON "environment_lifecycle_defaults"("updated_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "environment_lifecycle_defaults_workspace_id_project_id_envi_key" ON "environment_lifecycle_defaults"("workspace_id", "project_id", "environment_id");

-- CreateIndex
CREATE UNIQUE INDEX "credential_rotations_change_request_id_key" ON "credential_rotations"("change_request_id");

-- CreateIndex
CREATE INDEX "credential_rotations_secret_id_created_at_idx" ON "credential_rotations"("secret_id", "created_at");

-- CreateIndex
CREATE INDEX "credential_rotations_environment_id_created_at_idx" ON "credential_rotations"("environment_id", "created_at");

-- CreateIndex
CREATE INDEX "credential_rotations_workspace_id_status_created_at_idx" ON "credential_rotations"("workspace_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "credential_rotations_status_scheduled_at_idx" ON "credential_rotations"("status", "scheduled_at");

-- CreateIndex
CREATE INDEX "credential_rotations_requested_by_id_idx" ON "credential_rotations"("requested_by_id");

-- CreateIndex
CREATE INDEX "credential_rotations_retry_of_id_idx" ON "credential_rotations"("retry_of_id");

-- CreateIndex
CREATE INDEX "credential_rotations_encryption_key_id_idx" ON "credential_rotations"("encryption_key_id");

-- CreateIndex
CREATE UNIQUE INDEX "credential_rotations_workspace_id_id_key" ON "credential_rotations"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "credential_rotations_workspace_id_idempotency_key_key" ON "credential_rotations"("workspace_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "credential_rotation_attempts_workspace_id_idx" ON "credential_rotation_attempts"("workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "credential_rotation_attempts_rotation_id_number_key" ON "credential_rotation_attempts"("rotation_id", "number");

-- CreateIndex
CREATE INDEX "security_detection_rules_updated_by_id_idx" ON "security_detection_rules"("updated_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "security_detection_rules_workspace_id_key_key" ON "security_detection_rules"("workspace_id", "key");

-- CreateIndex
CREATE INDEX "security_alerts_workspace_id_status_last_seen_at_idx" ON "security_alerts"("workspace_id", "status", "last_seen_at" DESC);

-- CreateIndex
CREATE INDEX "security_alerts_project_id_idx" ON "security_alerts"("project_id");

-- CreateIndex
CREATE INDEX "security_alerts_environment_id_idx" ON "security_alerts"("environment_id");

-- CreateIndex
CREATE INDEX "security_alerts_secret_id_idx" ON "security_alerts"("secret_id");

-- CreateIndex
CREATE INDEX "security_alerts_rotation_id_idx" ON "security_alerts"("rotation_id");

-- CreateIndex
CREATE INDEX "security_alerts_subject_user_id_idx" ON "security_alerts"("subject_user_id");

-- CreateIndex
CREATE INDEX "security_alerts_assignee_id_idx" ON "security_alerts"("assignee_id");

-- CreateIndex
CREATE INDEX "security_alerts_acknowledged_by_id_idx" ON "security_alerts"("acknowledged_by_id");

-- CreateIndex
CREATE INDEX "security_alerts_resolved_by_id_idx" ON "security_alerts"("resolved_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "security_alerts_workspace_id_dedupe_key_key" ON "security_alerts"("workspace_id", "dedupe_key");

-- CreateIndex
CREATE INDEX "secret_rotation_policies_expires_at_idx" ON "secret_rotation_policies"("expires_at");

-- CreateIndex
CREATE INDEX "secret_rotation_policies_owner_user_id_idx" ON "secret_rotation_policies"("owner_user_id");

-- CreateIndex
CREATE INDEX "secret_rotation_policies_updated_by_id_idx" ON "secret_rotation_policies"("updated_by_id");

-- AddForeignKey
ALTER TABLE "environment_lifecycle_defaults" ADD CONSTRAINT "environment_lifecycle_defaults_environment_fkey" FOREIGN KEY ("workspace_id", "project_id", "environment_id") REFERENCES "environments"("workspace_id", "project_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "environment_lifecycle_defaults" ADD CONSTRAINT "environment_lifecycle_defaults_updated_by_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credential_rotations" ADD CONSTRAINT "credential_rotations_environment_fkey" FOREIGN KEY ("workspace_id", "project_id", "environment_id") REFERENCES "environments"("workspace_id", "project_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credential_rotations" ADD CONSTRAINT "credential_rotations_secret_fkey" FOREIGN KEY ("workspace_id", "secret_id") REFERENCES "secrets"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credential_rotations" ADD CONSTRAINT "credential_rotations_requested_by_fkey" FOREIGN KEY ("requested_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credential_rotations" ADD CONSTRAINT "credential_rotations_change_request_fkey" FOREIGN KEY ("change_request_id") REFERENCES "change_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credential_rotations" ADD CONSTRAINT "credential_rotations_retry_of_fkey" FOREIGN KEY ("retry_of_id") REFERENCES "credential_rotations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credential_rotations" ADD CONSTRAINT "credential_rotations_encryption_key_fkey" FOREIGN KEY ("workspace_id", "encryption_key_id") REFERENCES "encryption_keys"("workspace_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credential_rotation_attempts" ADD CONSTRAINT "credential_rotation_attempts_rotation_fkey" FOREIGN KEY ("workspace_id", "rotation_id") REFERENCES "credential_rotations"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_detection_rules" ADD CONSTRAINT "security_detection_rules_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_detection_rules" ADD CONSTRAINT "security_detection_rules_updated_by_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_alerts" ADD CONSTRAINT "security_alerts_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_alerts" ADD CONSTRAINT "security_alerts_project_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_alerts" ADD CONSTRAINT "security_alerts_environment_fkey" FOREIGN KEY ("environment_id") REFERENCES "environments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_alerts" ADD CONSTRAINT "security_alerts_secret_fkey" FOREIGN KEY ("secret_id") REFERENCES "secrets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_alerts" ADD CONSTRAINT "security_alerts_rotation_fkey" FOREIGN KEY ("rotation_id") REFERENCES "credential_rotations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_alerts" ADD CONSTRAINT "security_alerts_subject_fkey" FOREIGN KEY ("subject_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_alerts" ADD CONSTRAINT "security_alerts_assignee_fkey" FOREIGN KEY ("assignee_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_alerts" ADD CONSTRAINT "security_alerts_acknowledged_by_fkey" FOREIGN KEY ("acknowledged_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_alerts" ADD CONSTRAINT "security_alerts_resolved_by_fkey" FOREIGN KEY ("resolved_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "secret_rotation_policies" ADD CONSTRAINT "secret_rotation_policies_owner_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "secret_rotation_policies" ADD CONSTRAINT "secret_rotation_policies_updated_by_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Integrity

ALTER TABLE "secret_rotation_policies"
  ADD CONSTRAINT "secret_rotation_policies_expiry_source_chk" CHECK (("expires_at" IS NULL) = ("expiry_source" IS NULL)),
  ADD CONSTRAINT "secret_rotation_policies_warning_days_chk" CHECK (
    cardinality("warning_days") <= 8 AND 1 <= ALL ("warning_days") AND 365 >= ALL ("warning_days")
  ),
  ADD CONSTRAINT "secret_rotation_policies_warned_days_chk" CHECK (cardinality("warned_days") <= 8),
  ADD CONSTRAINT "secret_rotation_policies_grace_chk" CHECK ("grace_hours" BETWEEN 0 AND 720),
  ADD CONSTRAINT "secret_rotation_policies_escalate_chk" CHECK (
    "escalate_after_hours" IS NULL OR "escalate_after_hours" BETWEEN 1 AND 720
  ),
  ADD CONSTRAINT "secret_rotation_policies_auto_rotate_chk" CHECK (NOT "auto_rotate" OR "mode" = 'MANAGED'),
  ADD CONSTRAINT "secret_rotation_policies_provider_chk" CHECK (
    ("mode" <> 'MANAGED' OR "provider" IS NOT NULL)
    AND ("provider" IS NULL OR "provider" ~ '^[a-z][a-z0-9_]{0,39}$')
  ),
  ADD CONSTRAINT "secret_rotation_policies_provider_config_chk" CHECK (
    jsonb_typeof("provider_config") = 'object' AND pg_column_size("provider_config") <= 4096
  ),
  ADD CONSTRAINT "secret_rotation_policies_recipients_chk" CHECK (
    cardinality("notify_user_ids") <= 10 AND cardinality("sync_mapping_ids") <= 10
  );

ALTER TABLE "environment_lifecycle_defaults"
  ADD CONSTRAINT "environment_lifecycle_defaults_warning_days_chk" CHECK (
    cardinality("warning_days") <= 8 AND 1 <= ALL ("warning_days") AND 365 >= ALL ("warning_days")
  ),
  ADD CONSTRAINT "environment_lifecycle_defaults_interval_chk" CHECK (
    "rotation_interval_days" IS NULL OR "rotation_interval_days" BETWEEN 1 AND 3650
  );
CREATE TRIGGER "environment_lifecycle_defaults_immutable" BEFORE UPDATE ON "environment_lifecycle_defaults"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'workspace_id', 'project_id', 'environment_id'
  );

ALTER TABLE "credential_rotations"
  ADD CONSTRAINT "credential_rotations_attempt_chk" CHECK ("attempt" >= 0 AND "max_attempts" BETWEEN 1 AND 20),
  ADD CONSTRAINT "credential_rotations_provider_chk" CHECK (
    ("mode" <> 'MANAGED' OR "provider" IS NOT NULL)
    AND ("provider" IS NULL OR "provider" ~ '^[a-z][a-z0-9_]{0,39}$')
  ),
  ADD CONSTRAINT "credential_rotations_envelope_complete_chk" CHECK (
    num_nulls("staged_version_id", "ciphertext", "iv", "auth_tag", "encrypted_data_key", "algorithm", "envelope_version", "encryption_key_id") IN (0, 8)
  ),
  ADD CONSTRAINT "credential_rotations_iv_len_chk" CHECK ("iv" IS NULL OR octet_length("iv") = 12),
  ADD CONSTRAINT "credential_rotations_auth_tag_len_chk" CHECK ("auth_tag" IS NULL OR octet_length("auth_tag") = 16),
  -- A replacement is staged only while it can still become a version.
  ADD CONSTRAINT "credential_rotations_staged_cleared_chk" CHECK (
    "ciphertext" IS NULL
    OR ("new_version_id" IS NULL AND "status"::text NOT IN ('SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED'))
  ),
  ADD CONSTRAINT "credential_rotations_waiting_chk" CHECK (
    ("status" = 'WAITING') = ("waiting_for" IS NOT NULL)
    AND ("waiting_for" IS NULL OR "waiting_for" IN ('SYNC', 'GRACE_PERIOD'))
  ),
  ADD CONSTRAINT "credential_rotations_lease_chk" CHECK ("status" <> 'RUNNING' OR "lease_owner" IS NOT NULL),
  ADD CONSTRAINT "credential_rotations_finished_chk" CHECK (
    "status"::text NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED') OR "finished_at" IS NOT NULL
  ),
  ADD CONSTRAINT "credential_rotations_idempotency_chk" CHECK (
    "idempotency_key" IS NULL OR "idempotency_key" ~ '^[A-Za-z0-9:_.-]{1,128}$'
  ),
  ADD CONSTRAINT "credential_rotations_external_state_chk" CHECK (
    jsonb_typeof("external_state") = 'object' AND pg_column_size("external_state") <= 4096
  ),
  ADD CONSTRAINT "credential_rotations_targets_chk" CHECK (
    jsonb_typeof("targets") = 'array' AND pg_column_size("targets") <= 16384
    AND cardinality("sync_mapping_ids") <= 10
  );

-- One rotation per credential at a time.
CREATE UNIQUE INDEX "credential_rotations_active_key" ON "credential_rotations" ("secret_id")
  WHERE "status" IN ('AWAITING_APPROVAL', 'QUEUED', 'RUNNING', 'RETRY_SCHEDULED', 'WAITING', 'NEEDS_ATTENTION');
CREATE INDEX "credential_rotations_claim_idx" ON "credential_rotations" ("scheduled_at")
  WHERE "status" IN ('QUEUED', 'RETRY_SCHEDULED', 'WAITING');
CREATE INDEX "credential_rotations_lease_idx" ON "credential_rotations" ("lease_expires_at")
  WHERE "status" = 'RUNNING';

CREATE FUNCTION "envvault_check_credential_rotation_transition"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."step" < OLD."step" THEN
    RAISE EXCEPTION 'a rotation cannot move back from step % to %', OLD."step", NEW."step"
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status" = OLD."status" THEN
    RETURN NEW;
  END IF;
  IF (OLD."status"::text, NEW."status"::text) NOT IN (
    ('AWAITING_APPROVAL', 'QUEUED'), ('AWAITING_APPROVAL', 'CANCELLED'),
    ('QUEUED', 'RUNNING'), ('QUEUED', 'CANCELLED'),
    ('RUNNING', 'SUCCEEDED'), ('RUNNING', 'PARTIAL'), ('RUNNING', 'FAILED'),
    ('RUNNING', 'CANCELLED'), ('RUNNING', 'RETRY_SCHEDULED'), ('RUNNING', 'WAITING'),
    ('RUNNING', 'NEEDS_ATTENTION'),
    ('RETRY_SCHEDULED', 'RUNNING'), ('RETRY_SCHEDULED', 'CANCELLED'), ('RETRY_SCHEDULED', 'FAILED'),
    ('WAITING', 'RUNNING'), ('WAITING', 'PARTIAL'),
    ('PARTIAL', 'QUEUED'),
    ('NEEDS_ATTENTION', 'FAILED')
  ) THEN
    RAISE EXCEPTION 'a rotation cannot move from % to %', OLD."status", NEW."status"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "credential_rotations_transition" BEFORE UPDATE OF "status", "step" ON "credential_rotations"
  FOR EACH ROW EXECUTE FUNCTION "envvault_check_credential_rotation_transition"();
CREATE TRIGGER "credential_rotations_identity_immutable" BEFORE UPDATE ON "credential_rotations"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'workspace_id', 'project_id', 'environment_id', 'secret_id', 'trigger', 'mode', 'idempotency_key', 'created_at'
  );

ALTER TABLE "credential_rotation_attempts"
  ADD CONSTRAINT "credential_rotation_attempts_number_chk" CHECK ("number" >= 1);
CREATE TRIGGER "credential_rotation_attempts_immutable" BEFORE UPDATE ON "credential_rotation_attempts"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'workspace_id', 'rotation_id', 'number', 'worker_id', 'started_at'
  );

ALTER TABLE "security_detection_rules"
  ADD CONSTRAINT "security_detection_rules_key_chk" CHECK ("key" ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  ADD CONSTRAINT "security_detection_rules_threshold_chk" CHECK ("threshold" BETWEEN 1 AND 10000),
  ADD CONSTRAINT "security_detection_rules_window_chk" CHECK ("window_minutes" BETWEEN 1 AND 1440);
CREATE TRIGGER "security_detection_rules_immutable" BEFORE UPDATE ON "security_detection_rules"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"('workspace_id', 'key');

ALTER TABLE "security_alerts"
  ADD CONSTRAINT "security_alerts_type_chk" CHECK ("type" ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  ADD CONSTRAINT "security_alerts_detail_chk" CHECK (
    jsonb_typeof("detail") = 'object' AND pg_column_size("detail") <= 4096
  ),
  ADD CONSTRAINT "security_alerts_occurrences_chk" CHECK ("occurrences" >= 1 AND "last_seen_at" >= "first_seen_at"),
  ADD CONSTRAINT "security_alerts_resolved_chk" CHECK (("status" = 'RESOLVED') = ("resolved_at" IS NOT NULL)),
  ADD CONSTRAINT "security_alerts_acknowledged_chk" CHECK ("status" <> 'ACKNOWLEDGED' OR "acknowledged_at" IS NOT NULL);

CREATE FUNCTION "envvault_check_security_alert_transition"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."status" = OLD."status" THEN
    RETURN NEW;
  END IF;
  IF (OLD."status"::text, NEW."status"::text) NOT IN (
    ('OPEN', 'ACKNOWLEDGED'), ('OPEN', 'RESOLVED'), ('ACKNOWLEDGED', 'RESOLVED')
  ) THEN
    RAISE EXCEPTION 'an alert cannot move from % to %', OLD."status", NEW."status"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "security_alerts_transition" BEFORE UPDATE OF "status" ON "security_alerts"
  FOR EACH ROW EXECUTE FUNCTION "envvault_check_security_alert_transition"();
CREATE TRIGGER "security_alerts_identity_immutable" BEFORE UPDATE ON "security_alerts"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'workspace_id', 'type', 'kind', 'dedupe_key', 'first_seen_at', 'created_at'
  );

COMMIT;
