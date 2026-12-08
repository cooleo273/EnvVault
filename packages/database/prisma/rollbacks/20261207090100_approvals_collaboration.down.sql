-- Reverses 20261207090100_approvals_collaboration and the rename of
-- 20261207090000, and leaves that migration's added enum values in place, unused
-- (PostgreSQL cannot drop enum values). Review before running, with the API
-- stopped. Comments, reviewer assignments, temporary access history, shares and
-- their retrieval records are dropped; access already granted stays until its
-- own expiry. Requests in a Phase 6 state are cancelled, and items of a Phase 6
-- operation are removed, so Phase 5C can read what remains.
-- Afterwards remove both migrations' rows from _prisma_migrations.

BEGIN;

DROP TABLE "secret_share_accesses";
DROP TABLE "secret_shares";
DROP TABLE "temporary_access_grants";
DROP FUNCTION "envvault_check_temporary_grant_policy"();
DROP TABLE "change_request_comments";
DROP FUNCTION "envvault_check_comment_parent"();
DROP TABLE "change_request_reviewers";

DROP TRIGGER "change_approvals_current_revision" ON "change_approvals";
DROP FUNCTION "envvault_check_change_approval"();
DROP TRIGGER "change_approvals_decision_immutable" ON "change_approvals";
DROP TRIGGER "change_request_items_proposal_immutable" ON "change_request_items";
DROP TRIGGER "change_requests_kind_immutable" ON "change_requests";
DROP TRIGGER "change_requests_status_transition" ON "change_requests";
DROP FUNCTION "envvault_check_change_request_transition"();

UPDATE "change_requests" SET "status" = 'CANCELLED', "closed_at" = COALESCE("closed_at", CURRENT_TIMESTAMP)
WHERE "status"::text IN ('DRAFT', 'EXECUTING', 'FAILED', 'CONFLICTED') OR "kind" <> 'SECRET_CHANGE';
DELETE FROM "change_request_items" WHERE "operation"::text IN ('RESTORE', 'ROLLBACK', 'METADATA');
-- Only one decision per reviewer fits the 5C index: keep the latest.
DELETE FROM "change_approvals" a USING "change_approvals" b
WHERE a."change_request_id" = b."change_request_id" AND a."reviewer_id" = b."reviewer_id"
  AND a."revision" < b."revision";

ALTER TABLE "change_approvals"
  DROP CONSTRAINT "change_approvals_revision_chk",
  DROP CONSTRAINT "change_approvals_digest_chk";
DROP INDEX "change_approvals_change_request_id_reviewer_id_revision_key";
ALTER TABLE "change_approvals" DROP COLUMN "proposal_digest", DROP COLUMN "revision";
CREATE UNIQUE INDEX "change_approvals_change_request_id_reviewer_id_key" ON "change_approvals"("change_request_id", "reviewer_id");

ALTER TABLE "change_request_items"
  DROP CONSTRAINT "change_request_items_value_matches_operation_chk",
  DROP CONSTRAINT "change_request_items_rollback_target_chk",
  DROP CONSTRAINT "change_request_items_expected_revision_chk",
  DROP CONSTRAINT "change_request_items_metadata_chk",
  DROP COLUMN "change_reason",
  DROP COLUMN "expected_revision",
  DROP COLUMN "kms_key_version",
  DROP COLUMN "metadata",
  DROP COLUMN "target_version_id";
ALTER TABLE "change_request_items"
  ADD CONSTRAINT "change_request_items_value_matches_operation_chk" CHECK (("operation" = 'DELETE') = ("ciphertext" IS NULL));

DROP INDEX "change_requests_workspace_id_status_created_at_idx";
DROP INDEX "change_requests_status_expires_at_idx";
ALTER TABLE "change_requests"
  DROP CONSTRAINT "change_requests_revision_chk",
  DROP CONSTRAINT "change_requests_digest_chk",
  DROP CONSTRAINT "change_requests_json_chk",
  DROP COLUMN "execution_started_at",
  DROP COLUMN "kind",
  DROP COLUMN "outcome",
  DROP COLUMN "payload",
  DROP COLUMN "proposal_digest",
  DROP COLUMN "revision",
  DROP COLUMN "submitted_at",
  DROP COLUMN "summary";

DROP TYPE "ChangeRequestKind";
DROP TYPE "TemporaryAccessStatus";
DROP TYPE "SecretShareMode";

ALTER TYPE "ChangeRequestStatus" RENAME VALUE 'PENDING_REVIEW' TO 'OPEN';

COMMIT;
