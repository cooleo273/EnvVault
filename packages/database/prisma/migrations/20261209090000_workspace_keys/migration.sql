-- Workspace key encryption keys (docs/design/key-management.md, section 3).
-- A row with provider 'kek' is one version of one workspace's key. It holds
-- that key wrapped by a root provider, never the key itself. Rows of other
-- providers keep describing a key the provider holds, and carry no wrapping.
--
-- Review notes
-- - Additive. encryption_keys gains ten nullable columns; existing rows keep
--   every value and read as keys without a wrapping, which is what they are.
-- - No key is created, wrapped or moved here. Workspace keys appear when the
--   API first writes with the new provider, or when `keys:migrate` runs.
-- - The immutability trigger is replaced by one that also protects key_version.
-- - One transaction: a failure leaves the schema as it was.

BEGIN;

ALTER TABLE "encryption_keys"
  ADD COLUMN "key_version" INTEGER,
  ADD COLUMN "wrapped_key" BYTEA,
  ADD COLUMN "root_provider" VARCHAR(32),
  ADD COLUMN "root_key_ref" VARCHAR(2048),
  ADD COLUMN "root_key_version" INTEGER,
  ADD COLUMN "previous_wrapped_key" BYTEA,
  ADD COLUMN "previous_root_provider" VARCHAR(32),
  ADD COLUMN "previous_root_key_ref" VARCHAR(2048),
  ADD COLUMN "previous_root_key_version" INTEGER,
  ADD COLUMN "verified_at" TIMESTAMPTZ(3);

ALTER TABLE "encryption_keys"
  -- A wrapping is complete or absent.
  ADD CONSTRAINT "encryption_keys_wrapping_chk" CHECK (
    (
      "key_version" IS NULL AND "wrapped_key" IS NULL AND "root_provider" IS NULL
      AND "root_key_ref" IS NULL AND "root_key_version" IS NULL
    ) OR (
      -- Each column is tested for NULL by name: a CHECK passes on NULL.
      "key_version" IS NOT NULL AND "wrapped_key" IS NOT NULL AND "root_provider" IS NOT NULL
      AND "root_key_ref" IS NOT NULL AND "root_key_version" IS NOT NULL
      AND "key_version" > 0 AND "root_key_version" > 0
      AND octet_length("wrapped_key") BETWEEN 1 AND 4096
      AND length(btrim("root_provider")) > 0 AND length(btrim("root_key_ref")) > 0
    )
  ),
  -- Only a workspace key has one, and it always does.
  ADD CONSTRAINT "encryption_keys_kek_chk" CHECK (("kms_provider" = 'kek') = ("wrapped_key" IS NOT NULL)),
  -- An envelope names a workspace key by this row's id.
  ADD CONSTRAINT "encryption_keys_kek_ref_chk" CHECK ("kms_provider" <> 'kek' OR "kms_key_ref" = "id"::text),
  -- A workspace key never wraps itself with another workspace key.
  ADD CONSTRAINT "encryption_keys_root_chk" CHECK (
    ("root_provider" IS NULL OR "root_provider" <> 'kek')
    AND ("previous_root_provider" IS NULL OR "previous_root_provider" <> 'kek')
  ),
  -- The wrapping kept while a workspace moves to another root is complete or absent,
  -- and exists only beside a current one.
  ADD CONSTRAINT "encryption_keys_previous_wrapping_chk" CHECK (
    (
      "previous_wrapped_key" IS NULL AND "previous_root_provider" IS NULL
      AND "previous_root_key_ref" IS NULL AND "previous_root_key_version" IS NULL
    ) OR (
      "wrapped_key" IS NOT NULL AND "previous_wrapped_key" IS NOT NULL
      AND "previous_root_provider" IS NOT NULL AND "previous_root_key_ref" IS NOT NULL
      AND "previous_root_key_version" IS NOT NULL AND "previous_root_key_version" > 0
      AND octet_length("previous_wrapped_key") BETWEEN 1 AND 4096
      AND length(btrim("previous_root_provider")) > 0 AND length(btrim("previous_root_key_ref")) > 0
    )
  );

CREATE UNIQUE INDEX "encryption_keys_workspace_key_version_key"
  ON "encryption_keys" ("workspace_id", "key_version") WHERE "kms_provider" = 'kek';

-- The key version is part of what the root provider authenticates, so it never changes.
DROP TRIGGER "encryption_keys_immutable" ON "encryption_keys";
CREATE TRIGGER "encryption_keys_immutable" BEFORE UPDATE ON "encryption_keys"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'workspace_id', 'version', 'kms_provider', 'kms_key_ref', 'key_version'
  );

COMMIT;
