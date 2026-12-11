import { describe, expect, it } from 'vitest';
import {
  CHANGE_REQUEST_STATUSES,
  CHANGE_REQUEST_TRANSITIONS,
  canTransitionChangeRequest,
  directWritesRequireChangeRequest,
  isTerminalChangeRequestStatus,
  requiredChangeApprovals,
} from './change-request.js';

describe('change request lifecycle', () => {
  it('lets nothing leave a terminal state', () => {
    for (const status of CHANGE_REQUEST_STATUSES) {
      if (!isTerminalChangeRequestStatus(status)) continue;
      expect(CHANGE_REQUEST_TRANSITIONS[status]).toEqual([]);
    }
  });

  it('reaches APPLIED only through APPROVED and EXECUTING', () => {
    const into = (target: string) =>
      CHANGE_REQUEST_STATUSES.filter((from) => canTransitionChangeRequest(from, target as never));
    expect(into('APPLIED')).toEqual(['EXECUTING']);
    expect(into('EXECUTING')).toEqual(['APPROVED']);
    expect(into('APPROVED')).toEqual(['PENDING_REVIEW']);
  });

  it('refuses to skip review or to run twice', () => {
    expect(canTransitionChangeRequest('DRAFT', 'APPROVED')).toBe(false);
    expect(canTransitionChangeRequest('PENDING_REVIEW', 'EXECUTING')).toBe(false);
    expect(canTransitionChangeRequest('APPLIED', 'EXECUTING')).toBe(false);
    expect(canTransitionChangeRequest('REJECTED', 'PENDING_REVIEW')).toBe(false);
    expect(canTransitionChangeRequest('FAILED', 'EXECUTING')).toBe(false);
  });

  it('sends a changed or conflicted proposal back to review', () => {
    expect(canTransitionChangeRequest('APPROVED', 'PENDING_REVIEW')).toBe(true);
    expect(canTransitionChangeRequest('CONFLICTED', 'PENDING_REVIEW')).toBe(true);
    expect(canTransitionChangeRequest('CONFLICTED', 'EXECUTING')).toBe(false);
  });

  it('never moves a state to itself', () => {
    for (const status of CHANGE_REQUEST_STATUSES) {
      expect(canTransitionChangeRequest(status, status)).toBe(false);
    }
  });

  it('asks for at least one approval and lets the environment raise it', () => {
    expect(requiredChangeApprovals(0)).toBe(1);
    expect(requiredChangeApprovals(3)).toBe(3);
  });

  it('closes the direct write path only where reviewers are configured', () => {
    expect(directWritesRequireChangeRequest({ isProtected: true, requiredApprovals: 1 })).toBe(
      true,
    );
    expect(directWritesRequireChangeRequest({ isProtected: true, requiredApprovals: 0 })).toBe(
      false,
    );
    expect(directWritesRequireChangeRequest({ isProtected: false, requiredApprovals: 2 })).toBe(
      false,
    );
  });
});
