-- Part 1 of 2: a change request kind for changes to a workspace's key.
--
-- PostgreSQL refuses to use an enum value in the transaction that added it, so
-- the value gets a migration of its own. Nothing is rewritten and no request
-- changes. PostgreSQL cannot drop enum values, so the rollback script of part 2
-- leaves the value in place, unused.

ALTER TYPE "ChangeRequestKind" ADD VALUE IF NOT EXISTS 'WORKSPACE_KEY_CHANGE';
