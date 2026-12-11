import { HttpStatus } from '@nestjs/common';
import { COLLABORATION_ERROR_CODES } from '@envvault/shared';
import { ApiException } from '../common/api-exception.js';

/** The revision and digest a reviewer says they looked at. */
export interface ReviewStamp {
  revision: number;
  proposalDigest: string;
}

interface Reviewable {
  status: string;
  expiresAt: Date | null;
  requestedById: string;
  revision: number;
  proposalDigest: string | null;
  approvals: readonly { reviewerId: string; revision: number }[];
}

/**
 * The rules of a decision that hold for every change request, whatever it is
 * about, in the order they are checked. Who is eligible is not decided here:
 * that depends on the kind.
 *
 * Returns EXPIRED or SELF for the two cases the caller records in its own
 * way, throws for the rest, and returns OK when the decision may be stored.
 */
export function reviewPrelude(
  record: Reviewable,
  userId: string,
  stamp: ReviewStamp,
  now: Date,
): 'OK' | 'EXPIRED' | 'SELF' {
  if (record.status !== 'PENDING_REVIEW') {
    throw new ApiException(
      HttpStatus.CONFLICT,
      COLLABORATION_ERROR_CODES.CHANGE_REQUEST_INVALID_STATE,
      'This request is not waiting for review.',
    );
  }
  if (record.expiresAt && record.expiresAt <= now) return 'EXPIRED';
  if (record.requestedById === userId) return 'SELF';
  if (record.revision !== stamp.revision || record.proposalDigest !== stamp.proposalDigest) {
    throw new ApiException(
      HttpStatus.CONFLICT,
      COLLABORATION_ERROR_CODES.CHANGE_REQUEST_STALE,
      'This request changed since you opened it. Review the current revision.',
    );
  }
  if (record.approvals.some((a) => a.reviewerId === userId && a.revision === record.revision)) {
    throw new ApiException(
      HttpStatus.CONFLICT,
      COLLABORATION_ERROR_CODES.CHANGE_REQUEST_ALREADY_REVIEWED,
      'You already reviewed this revision.',
    );
  }
  return 'OK';
}
