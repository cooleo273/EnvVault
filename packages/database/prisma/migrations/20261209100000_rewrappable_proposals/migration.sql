-- Lets the wrapped data key of a proposed value be replaced, so key migration
-- and rotation can rewrap open change requests (docs/design/key-management.md,
-- section 6).
--
-- Review notes
-- - No data changes. One trigger is replaced by the same trigger without
--   'encrypted_data_key' in its list. The proposed value itself stays
--   immutable: ciphertext, iv and auth_tag are still protected.
-- - Approvals stay bound. The digest reviewers approve covers ciphertext, iv
--   and auth_tag, not the wrapped key, so a rewrap does not change it.
-- - This matches secret_versions, where the wrapped key was always replaceable.

BEGIN;

DROP TRIGGER "change_request_items_immutable" ON "change_request_items";
CREATE TRIGGER "change_request_items_immutable" BEFORE UPDATE ON "change_request_items"
  FOR EACH ROW EXECUTE FUNCTION "envvault_reject_immutable_column_change"(
    'workspace_id', 'change_request_id', 'operation', 'secret_id', 'secret_key', 'ciphertext', 'iv', 'auth_tag'
  );

COMMIT;
