-- Reverses 20261209090000_workspace_keys.
-- Review before running, with the API stopped. This DESTROYS every wrapped
-- workspace key. Any secret version, integration credential, change request
-- item or staged rotation still wrapped under a workspace key becomes
-- unreadable for good. Run `pnpm ops keys:migrate --to local` first and
-- confirm `keys:status` reports no envelope on provider 'kek'. The script
-- refuses to continue while such rows are still referenced.
-- Afterwards remove the migration's row from _prisma_migrations.

BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "encryption_keys" k
    WHERE k."kms_provider" = 'kek' AND (
      EXISTS (SELECT 1 FROM "secret_versions" v WHERE v."encryption_key_id" = k."id")
      OR EXISTS (SELECT 1 FROM "integration_connections" c WHERE c."encryption_key_id" = k."id")
      OR EXISTS (SELECT 1 FROM "change_request_items" i WHERE i."encryption_key_id" = k."id")
      OR EXISTS (SELECT 1 FROM "credential_rotations" r WHERE r."encryption_key_id" = k."id")
    )
  ) THEN
    RAISE EXCEPTION 'Workspace keys are still in use. Rewrap to the local keyring first.';
  END IF;
END $$;

DELETE FROM "encryption_keys" WHERE "kms_provider" = 'kek';
-- Deferred foreign key checks from the delete must run before the table is altered.
SET CONSTRAINTS ALL IMMEDIATE;

DROP TRIGGER "encryption_keys_immutable" ON "encryption_keys";
CREATE TRIGGER "encryption_keys_immutable" BEFORE UPDATE ON "encryption_keys"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'workspace_id', 'version', 'kms_provider', 'kms_key_ref'
  );

DROP INDEX "encryption_keys_workspace_key_version_key";

ALTER TABLE "encryption_keys"
  DROP CONSTRAINT "encryption_keys_previous_wrapping_chk",
  DROP CONSTRAINT "encryption_keys_root_chk",
  DROP CONSTRAINT "encryption_keys_kek_ref_chk",
  DROP CONSTRAINT "encryption_keys_kek_chk",
  DROP CONSTRAINT "encryption_keys_wrapping_chk",
  DROP COLUMN "verified_at",
  DROP COLUMN "previous_root_key_version",
  DROP COLUMN "previous_root_key_ref",
  DROP COLUMN "previous_root_provider",
  DROP COLUMN "previous_wrapped_key",
  DROP COLUMN "root_key_version",
  DROP COLUMN "root_key_ref",
  DROP COLUMN "root_provider",
  DROP COLUMN "wrapped_key",
  DROP COLUMN "key_version";

COMMIT;
