-- Phase 6, part 1 of 2: states and operations for change requests.
--
-- PostgreSQL refuses to use an enum value in the transaction that added it, and
-- part 2 needs these in a transition trigger and in checks, so they get a
-- migration of their own. OPEN is renamed to PENDING_REVIEW: rows and the column
-- default follow the rename, nothing is rewritten and no request changes state.
-- PostgreSQL cannot drop enum values, so the rollback script renames
-- PENDING_REVIEW back and leaves the added values in place, unused.

ALTER TYPE "ChangeRequestStatus" RENAME VALUE 'OPEN' TO 'PENDING_REVIEW';
ALTER TYPE "ChangeRequestStatus" ADD VALUE IF NOT EXISTS 'DRAFT';
ALTER TYPE "ChangeRequestStatus" ADD VALUE IF NOT EXISTS 'EXECUTING';
ALTER TYPE "ChangeRequestStatus" ADD VALUE IF NOT EXISTS 'FAILED';
ALTER TYPE "ChangeRequestStatus" ADD VALUE IF NOT EXISTS 'CONFLICTED';
ALTER TYPE "SecretChangeOperation" ADD VALUE IF NOT EXISTS 'RESTORE';
ALTER TYPE "SecretChangeOperation" ADD VALUE IF NOT EXISTS 'ROLLBACK';
ALTER TYPE "SecretChangeOperation" ADD VALUE IF NOT EXISTS 'METADATA';
