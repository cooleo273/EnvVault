-- Phase 6, part 2 of 2: change request revisions, reviewers and discussion,
-- temporary access history and expiring secret shares.
--
-- Review notes
-- - Additive. change_requests, change_request_items and change_approvals gain
--   columns with defaults or NULL; existing rows stay and read as revision 1.
--   Five tables are new.
-- - One index is replaced: an approval is now unique per reviewer and revision
--   (it was per reviewer), so a reviewer can decide again after a proposal
--   changed. Every existing row has revision 1, so the new index cannot fail.
-- - Approvals become immutable in every column, and a trigger refuses one that
--   names a revision or digest other than the request's current one, or a
--   request that is not waiting for review.
-- - A trigger enforces the status transitions of
--   packages/shared/src/domain/change-request.ts.
-- - Temporary access reuses access_policies for the grant itself; the new table
--   is its history. A trigger refuses a history row whose policy has no expiry
--   or outlives the grant, so a temporary grant cannot become a permanent one.
-- - Shares store no value and no token: a share references an immutable secret
--   version, and a link share keeps only the SHA-256 of its token. The
--   retrieval counter is bounded by a CHECK.
-- - Nothing outside the public schema is touched.
-- - Rollback: prisma/rollbacks/20261207090100_approvals_collaboration.down.sql.

BEGIN;

-- CreateEnum
CREATE TYPE "ChangeRequestKind" AS ENUM ('SECRET_CHANGE', 'SNAPSHOT_RESTORE', 'ACCESS_GRANT');
-- CreateEnum
CREATE TYPE "TemporaryAccessStatus" AS ENUM ('ACTIVE', 'EXPIRED', 'REVOKED');
-- CreateEnum
CREATE TYPE "SecretShareMode" AS ENUM ('RECIPIENT', 'LINK');

-- DropIndex
DROP INDEX "change_approvals_change_request_id_reviewer_id_key";

-- AlterTable
ALTER TABLE "change_approvals" ADD COLUMN     "proposal_digest" VARCHAR(64),
ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "change_request_items" ADD COLUMN     "change_reason" VARCHAR(500),
ADD COLUMN     "expected_revision" INTEGER,
ADD COLUMN     "kms_key_version" VARCHAR(255),
ADD COLUMN     "metadata" JSONB,
ADD COLUMN     "target_version_id" UUID;

-- AlterTable
ALTER TABLE "change_requests" ADD COLUMN     "execution_started_at" TIMESTAMPTZ(3),
ADD COLUMN     "kind" "ChangeRequestKind" NOT NULL DEFAULT 'SECRET_CHANGE',
ADD COLUMN     "outcome" JSONB,
ADD COLUMN     "payload" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN     "proposal_digest" VARCHAR(64),
ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "submitted_at" TIMESTAMPTZ(3),
ADD COLUMN     "summary" JSONB NOT NULL DEFAULT '{}';

-- CreateTable
CREATE TABLE "change_request_reviewers" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "change_request_id" UUID NOT NULL,
    "reviewer_id" UUID NOT NULL,
    "assigned_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "change_request_reviewers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "change_request_comments" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "change_request_id" UUID NOT NULL,
    "parent_id" UUID,
    "author_id" UUID,
    "body" VARCHAR(4000),
    "mentions" UUID[] DEFAULT ARRAY[]::UUID[],
    "resolved_at" TIMESTAMPTZ(3),
    "resolved_by_id" UUID,
    "edited_at" TIMESTAMPTZ(3),
    "deleted_at" TIMESTAMPTZ(3),
    "deleted_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "change_request_comments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "temporary_access_grants" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "environment_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "workspace_membership_id" UUID NOT NULL,
    "role_key" VARCHAR(64) NOT NULL,
    "role_name" VARCHAR(100) NOT NULL,
    "permissions" VARCHAR(100)[],
    "reason" VARCHAR(1000) NOT NULL,
    "status" "TemporaryAccessStatus" NOT NULL DEFAULT 'ACTIVE',
    "access_policy_id" UUID,
    "change_request_id" UUID,
    "granted_by_id" UUID,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "revoked_by_id" UUID,
    "expiring_notified_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "temporary_access_grants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "secret_shares" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "environment_id" UUID NOT NULL,
    "secret_id" UUID NOT NULL,
    "secret_version_id" UUID NOT NULL,
    "mode" "SecretShareMode" NOT NULL DEFAULT 'RECIPIENT',
    "token_digest" BYTEA,
    "recipient_user_id" UUID,
    "require_authentication" BOOLEAN NOT NULL DEFAULT true,
    "max_retrievals" INTEGER NOT NULL DEFAULT 1,
    "retrieval_count" INTEGER NOT NULL DEFAULT 0,
    "note" VARCHAR(500),
    "created_by_id" UUID,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "revoked_by_id" UUID,
    "last_retrieved_at" TIMESTAMPTZ(3),
    "expired_notified_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "secret_shares_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "secret_share_accesses" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "share_id" UUID NOT NULL,
    "outcome" VARCHAR(16) NOT NULL,
    "reason" VARCHAR(32),
    "user_id" UUID,
    "ip_address" INET,
    "user_agent" VARCHAR(512),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "secret_share_accesses_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "change_request_reviewers_reviewer_id_idx" ON "change_request_reviewers"("reviewer_id");

-- CreateIndex
CREATE INDEX "change_request_reviewers_assigned_by_id_idx" ON "change_request_reviewers"("assigned_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "change_request_reviewers_change_request_id_reviewer_id_key" ON "change_request_reviewers"("change_request_id", "reviewer_id");

-- CreateIndex
CREATE INDEX "change_request_comments_change_request_id_created_at_idx" ON "change_request_comments"("change_request_id", "created_at");

-- CreateIndex
CREATE INDEX "change_request_comments_author_id_idx" ON "change_request_comments"("author_id");

-- CreateIndex
CREATE INDEX "change_request_comments_resolved_by_id_idx" ON "change_request_comments"("resolved_by_id");

-- CreateIndex
CREATE INDEX "change_request_comments_deleted_by_id_idx" ON "change_request_comments"("deleted_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "change_request_comments_change_request_id_id_key" ON "change_request_comments"("change_request_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "temporary_access_grants_access_policy_id_key" ON "temporary_access_grants"("access_policy_id");

-- CreateIndex
CREATE INDEX "temporary_access_grants_workspace_id_status_expires_at_idx" ON "temporary_access_grants"("workspace_id", "status", "expires_at");

-- CreateIndex
CREATE INDEX "temporary_access_grants_environment_id_status_idx" ON "temporary_access_grants"("environment_id", "status");

-- CreateIndex
CREATE INDEX "temporary_access_grants_status_expires_at_idx" ON "temporary_access_grants"("status", "expires_at");

-- CreateIndex
CREATE INDEX "temporary_access_grants_user_id_idx" ON "temporary_access_grants"("user_id");

-- CreateIndex
CREATE INDEX "temporary_access_grants_change_request_id_idx" ON "temporary_access_grants"("change_request_id");

-- CreateIndex
CREATE INDEX "temporary_access_grants_granted_by_id_idx" ON "temporary_access_grants"("granted_by_id");

-- CreateIndex
CREATE INDEX "temporary_access_grants_revoked_by_id_idx" ON "temporary_access_grants"("revoked_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "temporary_access_grants_workspace_id_id_key" ON "temporary_access_grants"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "secret_shares_token_digest_key" ON "secret_shares"("token_digest");

-- CreateIndex
CREATE INDEX "secret_shares_environment_id_created_at_idx" ON "secret_shares"("environment_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "secret_shares_secret_id_idx" ON "secret_shares"("secret_id");

-- CreateIndex
CREATE INDEX "secret_shares_secret_version_id_idx" ON "secret_shares"("secret_version_id");

-- CreateIndex
CREATE INDEX "secret_shares_recipient_user_id_expires_at_idx" ON "secret_shares"("recipient_user_id", "expires_at");

-- CreateIndex
CREATE INDEX "secret_shares_expires_at_idx" ON "secret_shares"("expires_at");

-- CreateIndex
CREATE INDEX "secret_shares_created_by_id_idx" ON "secret_shares"("created_by_id");

-- CreateIndex
CREATE INDEX "secret_shares_revoked_by_id_idx" ON "secret_shares"("revoked_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "secret_shares_workspace_id_id_key" ON "secret_shares"("workspace_id", "id");

-- CreateIndex
CREATE INDEX "secret_share_accesses_share_id_created_at_idx" ON "secret_share_accesses"("share_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "secret_share_accesses_user_id_idx" ON "secret_share_accesses"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "change_approvals_change_request_id_reviewer_id_revision_key" ON "change_approvals"("change_request_id", "reviewer_id", "revision");

-- CreateIndex
CREATE INDEX "change_requests_workspace_id_status_created_at_idx" ON "change_requests"("workspace_id", "status", "created_at" DESC);

-- CreateIndex
CREATE INDEX "change_requests_status_expires_at_idx" ON "change_requests"("status", "expires_at");

-- AddForeignKey
ALTER TABLE "change_request_reviewers" ADD CONSTRAINT "change_request_reviewers_change_request_fkey" FOREIGN KEY ("workspace_id", "change_request_id") REFERENCES "change_requests"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "change_request_reviewers" ADD CONSTRAINT "change_request_reviewers_reviewer_id_fkey" FOREIGN KEY ("reviewer_id") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "change_request_reviewers" ADD CONSTRAINT "change_request_reviewers_assigned_by_id_fkey" FOREIGN KEY ("assigned_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "change_request_comments" ADD CONSTRAINT "change_request_comments_change_request_fkey" FOREIGN KEY ("workspace_id", "change_request_id") REFERENCES "change_requests"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "change_request_comments" ADD CONSTRAINT "change_request_comments_parent_fkey" FOREIGN KEY ("change_request_id", "parent_id") REFERENCES "change_request_comments"("change_request_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "change_request_comments" ADD CONSTRAINT "change_request_comments_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "change_request_comments" ADD CONSTRAINT "change_request_comments_resolved_by_id_fkey" FOREIGN KEY ("resolved_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "change_request_comments" ADD CONSTRAINT "change_request_comments_deleted_by_id_fkey" FOREIGN KEY ("deleted_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "temporary_access_grants" ADD CONSTRAINT "temporary_access_grants_environment_fkey" FOREIGN KEY ("workspace_id", "project_id", "environment_id") REFERENCES "environments"("workspace_id", "project_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "temporary_access_grants" ADD CONSTRAINT "temporary_access_grants_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "temporary_access_grants" ADD CONSTRAINT "temporary_access_grants_access_policy_id_fkey" FOREIGN KEY ("access_policy_id") REFERENCES "access_policies"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "temporary_access_grants" ADD CONSTRAINT "temporary_access_grants_change_request_id_fkey" FOREIGN KEY ("change_request_id") REFERENCES "change_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "temporary_access_grants" ADD CONSTRAINT "temporary_access_grants_granted_by_id_fkey" FOREIGN KEY ("granted_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "temporary_access_grants" ADD CONSTRAINT "temporary_access_grants_revoked_by_id_fkey" FOREIGN KEY ("revoked_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "secret_shares" ADD CONSTRAINT "secret_shares_environment_fkey" FOREIGN KEY ("workspace_id", "project_id", "environment_id") REFERENCES "environments"("workspace_id", "project_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "secret_shares" ADD CONSTRAINT "secret_shares_secret_fkey" FOREIGN KEY ("environment_id", "secret_id") REFERENCES "secrets"("environment_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "secret_shares" ADD CONSTRAINT "secret_shares_version_fkey" FOREIGN KEY ("secret_id", "secret_version_id") REFERENCES "secret_versions"("secret_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "secret_shares" ADD CONSTRAINT "secret_shares_recipient_user_id_fkey" FOREIGN KEY ("recipient_user_id") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "secret_shares" ADD CONSTRAINT "secret_shares_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "secret_shares" ADD CONSTRAINT "secret_shares_revoked_by_id_fkey" FOREIGN KEY ("revoked_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "secret_share_accesses" ADD CONSTRAINT "secret_share_accesses_share_fkey" FOREIGN KEY ("workspace_id", "share_id") REFERENCES "secret_shares"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "secret_share_accesses" ADD CONSTRAINT "secret_share_accesses_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- =============================================================================
-- Constraints Prisma cannot express
-- =============================================================================

ALTER TABLE "change_requests"
  ADD CONSTRAINT "change_requests_revision_chk" CHECK ("revision" >= 1),
  ADD CONSTRAINT "change_requests_digest_chk" CHECK (
    "proposal_digest" IS NULL OR "proposal_digest" ~ '^[0-9a-f]{64}$'
  ),
  ADD CONSTRAINT "change_requests_json_chk" CHECK (
    jsonb_typeof("summary") = 'object' AND pg_column_size("summary") <= 16384
    AND jsonb_typeof("payload") = 'object' AND pg_column_size("payload") <= 1048576
    AND ("outcome" IS NULL OR (jsonb_typeof("outcome") = 'object' AND pg_column_size("outcome") <= 16384))
  );

CREATE FUNCTION "envvault_check_change_request_transition"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."status" = OLD."status" THEN
    RETURN NEW;
  END IF;
  IF (OLD."status"::text, NEW."status"::text) NOT IN (
    ('DRAFT', 'PENDING_REVIEW'), ('DRAFT', 'CANCELLED'), ('DRAFT', 'EXPIRED'),
    ('PENDING_REVIEW', 'APPROVED'), ('PENDING_REVIEW', 'REJECTED'),
    ('PENDING_REVIEW', 'CANCELLED'), ('PENDING_REVIEW', 'EXPIRED'), ('PENDING_REVIEW', 'DRAFT'),
    ('APPROVED', 'EXECUTING'), ('APPROVED', 'PENDING_REVIEW'), ('APPROVED', 'CANCELLED'),
    ('APPROVED', 'EXPIRED'), ('APPROVED', 'CONFLICTED'),
    ('EXECUTING', 'APPLIED'), ('EXECUTING', 'FAILED'), ('EXECUTING', 'CONFLICTED'),
    ('CONFLICTED', 'PENDING_REVIEW'), ('CONFLICTED', 'CANCELLED'), ('CONFLICTED', 'EXPIRED')
  ) THEN
    RAISE EXCEPTION 'a change request cannot move from % to %', OLD."status", NEW."status"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "change_requests_status_transition" BEFORE UPDATE OF "status" ON "change_requests"
  FOR EACH ROW EXECUTE FUNCTION "envvault_check_change_request_transition"();
CREATE TRIGGER "change_requests_kind_immutable" BEFORE UPDATE ON "change_requests"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"('kind', 'created_at');

-- A value is proposed by CREATE and UPDATE only. For the three original
-- operations this is the rule it replaces, written the other way round.
ALTER TABLE "change_request_items"
  DROP CONSTRAINT "change_request_items_value_matches_operation_chk",
  ADD CONSTRAINT "change_request_items_value_matches_operation_chk" CHECK (
    ("operation"::text IN ('CREATE', 'UPDATE')) = ("ciphertext" IS NOT NULL)
  ),
  ADD CONSTRAINT "change_request_items_rollback_target_chk" CHECK (
    ("operation"::text = 'ROLLBACK') = ("target_version_id" IS NOT NULL)
  ),
  ADD CONSTRAINT "change_request_items_expected_revision_chk" CHECK (
    "expected_revision" IS NULL OR "expected_revision" >= 1
  ),
  ADD CONSTRAINT "change_request_items_metadata_chk" CHECK (
    "metadata" IS NULL OR (jsonb_typeof("metadata") = 'object' AND pg_column_size("metadata") <= 8192)
  );
CREATE TRIGGER "change_request_items_proposal_immutable" BEFORE UPDATE ON "change_request_items"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'expected_revision', 'target_version_id', 'metadata', 'change_reason', 'created_at'
  );

-- A decision is a record: no column of it changes after it is written.
ALTER TABLE "change_approvals"
  ADD CONSTRAINT "change_approvals_revision_chk" CHECK ("revision" >= 1),
  ADD CONSTRAINT "change_approvals_digest_chk" CHECK (
    "proposal_digest" IS NULL OR "proposal_digest" ~ '^[0-9a-f]{64}$'
  );
CREATE TRIGGER "change_approvals_decision_immutable" BEFORE UPDATE ON "change_approvals"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'decision', 'comment', 'revision', 'proposal_digest', 'created_at'
  );

-- A decision counts only for the proposal the reviewer saw.
CREATE FUNCTION "envvault_check_change_approval"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  current_status text;
  current_revision integer;
  current_digest text;
BEGIN
  SELECT "status"::text, "revision", "proposal_digest"
    INTO current_status, current_revision, current_digest
    FROM "change_requests" WHERE "id" = NEW."change_request_id";
  -- A missing request is reported by the foreign key constraint instead.
  IF current_status IS NULL THEN
    RETURN NEW;
  END IF;
  IF current_status <> 'PENDING_REVIEW' THEN
    RAISE EXCEPTION 'a change request in state % cannot be reviewed', current_status
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."revision" <> current_revision OR NEW."proposal_digest" IS DISTINCT FROM current_digest THEN
    RAISE EXCEPTION 'a review must name the current revision and digest of its change request'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "change_approvals_current_revision" BEFORE INSERT ON "change_approvals"
  FOR EACH ROW EXECUTE FUNCTION "envvault_check_change_approval"();

-- Requesters are not asked to review their own request either.
CREATE TRIGGER "change_request_reviewers_no_self_review" BEFORE INSERT ON "change_request_reviewers"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_self_approval"();
CREATE TRIGGER "change_request_reviewers_immutable" BEFORE UPDATE ON "change_request_reviewers"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'workspace_id', 'change_request_id', 'reviewer_id', 'created_at'
  );

ALTER TABLE "change_request_comments"
  ADD CONSTRAINT "change_request_comments_body_chk" CHECK (
    ("deleted_at" IS NULL) = ("body" IS NOT NULL) AND ("body" IS NULL OR char_length("body") >= 1)
  ),
  ADD CONSTRAINT "change_request_comments_mentions_chk" CHECK (cardinality("mentions") <= 10),
  ADD CONSTRAINT "change_request_comments_parent_chk" CHECK ("parent_id" IS NULL OR "parent_id" <> "id");
CREATE TRIGGER "change_request_comments_immutable" BEFORE UPDATE ON "change_request_comments"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'workspace_id', 'change_request_id', 'parent_id', 'created_at'
  );

-- Replies do not nest: a reply always points at a top level comment.
CREATE FUNCTION "envvault_check_comment_parent"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."parent_id" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "change_request_comments"
    WHERE "id" = NEW."parent_id" AND "parent_id" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'a reply cannot have replies of its own'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "change_request_comments_parent" BEFORE INSERT ON "change_request_comments"
  FOR EACH ROW EXECUTE FUNCTION "envvault_check_comment_parent"();

ALTER TABLE "temporary_access_grants"
  ADD CONSTRAINT "temporary_access_grants_expiry_chk" CHECK ("expires_at" > "created_at"),
  ADD CONSTRAINT "temporary_access_grants_revoked_chk" CHECK (
    ("status" = 'REVOKED') = ("revoked_at" IS NOT NULL)
  ),
  ADD CONSTRAINT "temporary_access_grants_live_policy_chk" CHECK (
    "status" = 'ACTIVE' OR "access_policy_id" IS NULL
  ),
  ADD CONSTRAINT "temporary_access_grants_permissions_chk" CHECK (
    "permissions" IS NOT NULL AND cardinality("permissions") BETWEEN 1 AND 64
  );
CREATE TRIGGER "temporary_access_grants_immutable" BEFORE UPDATE ON "temporary_access_grants"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'workspace_id', 'project_id', 'environment_id', 'user_id', 'workspace_membership_id',
    'role_key', 'permissions', 'reason', 'expires_at', 'created_at'
  );

-- The grant behind a temporary access row must end, and no later than the row says.
CREATE FUNCTION "envvault_check_temporary_grant_policy"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."access_policy_id" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "access_policies"
    WHERE "id" = NEW."access_policy_id"
      AND "workspace_id" = NEW."workspace_id"
      AND "environment_id" = NEW."environment_id"
      AND "workspace_membership_id" = NEW."workspace_membership_id"
      AND "effect" = 'ALLOW'
      AND "expires_at" IS NOT NULL
      AND "expires_at" <= NEW."expires_at"
  ) THEN
    RAISE EXCEPTION 'temporary access must point at an expiring ALLOW grant of the same member and environment'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "temporary_access_grants_policy" BEFORE INSERT ON "temporary_access_grants"
  FOR EACH ROW EXECUTE FUNCTION "envvault_check_temporary_grant_policy"();

ALTER TABLE "secret_shares"
  ADD CONSTRAINT "secret_shares_retrievals_chk" CHECK (
    "max_retrievals" BETWEEN 1 AND 10 AND "retrieval_count" BETWEEN 0 AND "max_retrievals"
  ),
  ADD CONSTRAINT "secret_shares_expiry_chk" CHECK ("expires_at" > "created_at"),
  ADD CONSTRAINT "secret_shares_mode_chk" CHECK (
    ("mode" = 'RECIPIENT' AND "recipient_user_id" IS NOT NULL AND "token_digest" IS NULL
      AND "require_authentication")
    OR ("mode" = 'LINK' AND "recipient_user_id" IS NULL AND "token_digest" IS NOT NULL
      AND octet_length("token_digest") = 32)
  );
CREATE TRIGGER "secret_shares_immutable" BEFORE UPDATE ON "secret_shares"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'workspace_id', 'project_id', 'environment_id', 'secret_id', 'secret_version_id', 'mode',
    'token_digest', 'recipient_user_id', 'require_authentication', 'max_retrievals', 'expires_at',
    'created_at'
  );

ALTER TABLE "secret_share_accesses"
  ADD CONSTRAINT "secret_share_accesses_outcome_chk" CHECK (
    ("outcome" = 'RETRIEVED' AND "reason" IS NULL) OR ("outcome" = 'REFUSED' AND "reason" IS NOT NULL)
  );
CREATE TRIGGER "secret_share_accesses_immutable" BEFORE UPDATE ON "secret_share_accesses"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'workspace_id', 'share_id', 'outcome', 'reason', 'ip_address', 'user_agent', 'created_at'
  );

COMMIT;
