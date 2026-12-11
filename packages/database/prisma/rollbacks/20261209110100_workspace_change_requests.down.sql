-- Reverses 20261209110100_workspace_change_requests, and leaves the enum value
-- of 20261209110000 in place, unused (PostgreSQL cannot drop enum values).
-- Review before running, with the API stopped. Requests of the kind
-- WORKSPACE_KEY_CHANGE have no project or environment and cannot exist in the
-- earlier schema. The script refuses while any exists: close or delete them
-- deliberately first.
-- Afterwards remove both migrations' rows from _prisma_migrations.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "change_requests" WHERE "kind" = 'WORKSPACE_KEY_CHANGE') THEN
    RAISE EXCEPTION 'Workspace change requests exist. Remove them deliberately before rolling back.';
  END IF;
END $$;

DROP INDEX "change_requests_execute_after_idx";

ALTER TABLE "change_requests"
  DROP CONSTRAINT "change_requests_delay_chk",
  DROP CONSTRAINT "change_requests_scope_chk",
  DROP CONSTRAINT "change_requests_workspace_id_fkey",
  DROP COLUMN "execute_after",
  ALTER COLUMN "project_id" SET NOT NULL,
  ALTER COLUMN "environment_id" SET NOT NULL;

COMMIT;
