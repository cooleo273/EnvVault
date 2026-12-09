-- Part 2 of 2: change requests that belong to a workspace, not to an environment
-- (docs/design/key-management.md, section 9).
--
-- Review notes
-- - No row changes. project_id and environment_id become nullable, and a CHECK
--   allows them to be NULL only for the kind WORKSPACE_KEY_CHANGE and requires
--   both for every other kind. Every existing request keeps both.
-- - PostgreSQL does not check a composite foreign key that has a NULL column,
--   so a request without an environment gets a plain foreign key to its
--   workspace. Existing rows already satisfy it through their environment.
-- - execute_after is new and NULL for every existing request. It is set only
--   for a request that waits out a delay in place of a second decision.
-- - One transaction: a failure leaves the schema as it was.

BEGIN;

ALTER TABLE "change_requests"
  ALTER COLUMN "project_id" DROP NOT NULL,
  ALTER COLUMN "environment_id" DROP NOT NULL,
  ADD COLUMN "execute_after" TIMESTAMPTZ(3);

ALTER TABLE "change_requests"
  ADD CONSTRAINT "change_requests_workspace_id_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  -- Each column is tested for NULL by name: a CHECK passes on NULL.
  ADD CONSTRAINT "change_requests_scope_chk" CHECK (
    ("kind" = 'WORKSPACE_KEY_CHANGE' AND "project_id" IS NULL AND "environment_id" IS NULL)
    OR ("kind" <> 'WORKSPACE_KEY_CHANGE' AND "project_id" IS NOT NULL AND "environment_id" IS NOT NULL)
  ),
  -- Only a workspace request waits out a delay, and only without required approvals.
  ADD CONSTRAINT "change_requests_delay_chk" CHECK (
    "execute_after" IS NULL OR ("kind" = 'WORKSPACE_KEY_CHANGE' AND "required_approvals" = 0)
  );

CREATE INDEX "change_requests_execute_after_idx"
  ON "change_requests" ("execute_after") WHERE "execute_after" IS NOT NULL;

COMMIT;
