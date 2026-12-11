-- Reverses 20261209100000_rewrappable_proposals: the wrapped key of a proposed
-- value becomes immutable again. No data changes. Open change requests that
-- were rewrapped keep their current wrapping.
-- Afterwards remove the migration's row from _prisma_migrations.

BEGIN;

DROP TRIGGER "change_request_items_immutable" ON "change_request_items";
CREATE TRIGGER "change_request_items_immutable" BEFORE UPDATE ON "change_request_items"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'workspace_id', 'change_request_id', 'operation', 'secret_id', 'secret_key', 'ciphertext', 'iv', 'auth_tag', 'encrypted_data_key'
  );

COMMIT;
