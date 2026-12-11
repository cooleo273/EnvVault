-- Phase 5C, part 1 of 2: new values for the sync job enums.
--
-- PostgreSQL refuses to use an enum value in the transaction that added it, and
-- part 2 needs these in a partial index, so they get a migration of their own.
-- Nothing here changes a row. PostgreSQL cannot drop enum values, so the
-- rollback script leaves them in place, unused.

ALTER TYPE "SyncJobStatus" ADD VALUE IF NOT EXISTS 'AWAITING_APPROVAL';
ALTER TYPE "SyncJobStatus" ADD VALUE IF NOT EXISTS 'RETRY_SCHEDULED';
ALTER TYPE "SyncJobStatus" ADD VALUE IF NOT EXISTS 'DEAD_LETTERED';
ALTER TYPE "SyncTrigger" ADD VALUE IF NOT EXISTS 'RECONCILIATION';
