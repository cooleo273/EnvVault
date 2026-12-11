-- Per workspace key configuration for customer managed keys
-- (docs/design/key-management.md, sections 4 and 10).
--
-- Review notes
-- - Two new tables, no change to any existing row. A workspace without a row
--   in workspace_key_configs is on the platform's key, as every workspace is
--   today.
-- - workspace_key_credentials holds the credential EnvVault uses to reach a
--   customer's own key provider, only as an envelope sealed under the platform
--   root. No column holds it in clear, and no settings column may hold one:
--   settings are what a person may read back.
-- - One transaction: a failure leaves the schema as it was.

BEGIN;

CREATE TABLE "workspace_key_credentials" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    -- The change request that proposed it. Not a foreign key: the credential is stored first.
    "change_request_id" UUID NOT NULL,
    "ciphertext" BYTEA NOT NULL,
    "iv" BYTEA NOT NULL,
    "auth_tag" BYTEA NOT NULL,
    "wrapped_key" BYTEA NOT NULL,
    "root_provider" VARCHAR(32) NOT NULL,
    "root_key_ref" VARCHAR(2048) NOT NULL,
    "root_key_version" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workspace_key_credentials_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "workspace_key_configs" (
    "workspace_id" UUID NOT NULL,
    "provider" VARCHAR(32) NOT NULL,
    "settings" JSONB NOT NULL DEFAULT '{}',
    "credential_id" UUID,
    "status" VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
    "last_checked_at" TIMESTAMPTZ(3),
    "last_error_code" VARCHAR(64),
    -- Set when a workspace moved to this root: the old wrappings are removed after it.
    "previous_wrapping_expires_at" TIMESTAMPTZ(3),
    "change_request_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "workspace_key_configs_pkey" PRIMARY KEY ("workspace_id")
);

CREATE UNIQUE INDEX "workspace_key_credentials_change_request_id_key"
  ON "workspace_key_credentials"("change_request_id");
CREATE INDEX "workspace_key_credentials_workspace_id_idx" ON "workspace_key_credentials"("workspace_id");
CREATE UNIQUE INDEX "workspace_key_configs_credential_id_key" ON "workspace_key_configs"("credential_id");

ALTER TABLE "workspace_key_credentials"
  ADD CONSTRAINT "workspace_key_credentials_workspace_id_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "workspace_key_credentials_envelope_chk" CHECK (
    octet_length("iv") = 12 AND octet_length("auth_tag") = 16
    AND octet_length("ciphertext") BETWEEN 1 AND 32768
    AND octet_length("wrapped_key") BETWEEN 1 AND 4096
    AND "root_key_version" > 0
    AND length(btrim("root_provider")) > 0 AND length(btrim("root_key_ref")) > 0
  ),
  -- A credential for a customer's provider is never wrapped by a workspace key.
  ADD CONSTRAINT "workspace_key_credentials_root_chk" CHECK ("root_provider" <> 'kek');

ALTER TABLE "workspace_key_configs"
  ADD CONSTRAINT "workspace_key_configs_workspace_id_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "workspace_key_configs_credential_id_fkey"
    FOREIGN KEY ("credential_id") REFERENCES "workspace_key_credentials"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "workspace_key_configs_provider_chk" CHECK ("provider" IN ('PLATFORM', 'VAULT_TRANSIT')),
  ADD CONSTRAINT "workspace_key_configs_status_chk" CHECK ("status" IN ('ACTIVE', 'UNREACHABLE', 'DENIED')),
  -- A customer's provider is reached with a credential; the platform's needs none here.
  ADD CONSTRAINT "workspace_key_configs_credential_chk" CHECK (
    ("provider" = 'VAULT_TRANSIT' AND "credential_id" IS NOT NULL)
    OR ("provider" = 'PLATFORM' AND "credential_id" IS NULL)
  ),
  ADD CONSTRAINT "workspace_key_configs_settings_chk" CHECK (
    jsonb_typeof("settings") = 'object' AND pg_column_size("settings") <= 32768
  );

CREATE TRIGGER "workspace_key_credentials_immutable" BEFORE UPDATE ON "workspace_key_credentials"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'id', 'workspace_id', 'change_request_id', 'ciphertext', 'iv', 'auth_tag', 'wrapped_key',
    'root_provider', 'root_key_ref', 'root_key_version', 'created_at'
  );
CREATE TRIGGER "workspace_key_configs_immutable" BEFORE UPDATE ON "workspace_key_configs"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"('workspace_id', 'created_at');

COMMIT;
