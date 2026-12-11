-- Reverses 20261209120000_workspace_key_configs.
-- Review before running, with the API stopped. A workspace on a customer's
-- key provider can only be read through the configuration and credential
-- stored here. The script refuses while any workspace is on one: return each
-- to the platform's key first, through an approved key change.
-- Afterwards remove the migration's row from _prisma_migrations.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "workspace_key_configs" WHERE "provider" <> 'PLATFORM') THEN
    RAISE EXCEPTION 'A workspace is on a customer managed key. Return it to the platform key first.';
  END IF;
END $$;

DROP TABLE "workspace_key_configs";
DROP TABLE "workspace_key_credentials";

COMMIT;
