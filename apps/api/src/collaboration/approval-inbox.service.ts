import { Injectable } from '@nestjs/common';
import { createRepositories, type InboxIntegrationApproval } from '@envvault/database';
import type {
  ApprovalInbox,
  ApprovalInboxItem,
  approvalInboxQuerySchema,
  ChangeRequestStatus,
  ChangeRequestView,
} from '@envvault/shared';
import type { z } from 'zod';
import type { AuthorizedWorkspace } from '../auth/principal.js';
import { DatabaseService } from '../database/database.service.js';
import { canReviewKind, loadVisibleEnvironments, type VisibleEnvironment } from './access.js';
import { ChangeRequestsService } from './change-requests.service.js';

type Query = z.output<typeof approvalInboxQuerySchema>;
type IntegrationStatus = 'PENDING' | 'APPROVED' | 'DENIED' | 'CANCELLED' | 'EXPIRED';

const INTEGRATION_LIMIT = 200;
const WORKSPACE_LIMIT = 50;

const INTEGRATION_STATUSES: Record<ChangeRequestView, IntegrationStatus[] | null> = {
  pending_review: ['PENDING'],
  requested: null,
  approved: ['APPROVED'],
  rejected: ['DENIED'],
  expired: ['EXPIRED'],
  completed: ['CANCELLED'],
  all: null,
};

const STATUS_OF: Record<string, ChangeRequestStatus> = {
  PENDING: 'PENDING_REVIEW',
  APPROVED: 'APPROVED',
  DENIED: 'REJECTED',
  CANCELLED: 'CANCELLED',
  EXPIRED: 'EXPIRED',
};

/**
 * One list of everything waiting on a person across a workspace: change
 * requests of every kind, and the approvals of the integration engine, which
 * keep their own records and are shown here through an adapter. The inbox
 * reads; every decision still goes through the route of the thing decided.
 * It lists only what the caller could open from its project.
 */
@Injectable()
export class ApprovalInboxService {
  constructor(
    private readonly database: DatabaseService,
    private readonly requests: ChangeRequestsService,
  ) {}

  private integrationItem(
    row: InboxIntegrationApproval,
    workspaceId: string,
    userId: string,
    environment: VisibleEnvironment | undefined,
  ): ApprovalInboxItem {
    const isRequester = row.requestedById === userId;
    return {
      source: 'integration',
      id: row.id,
      title: row.target ? `Integration approval: ${row.target}` : 'Integration approval',
      operation: row.kind,
      status: STATUS_OF[row.status] ?? 'PENDING_REVIEW',
      project: { id: row.projectId, name: row.projectName },
      environment: row.environment,
      requestedBy: row.requestedBy,
      requiredApprovals: row.requiredApprovals,
      approvals: row.approvals,
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      link: `/workspaces/${workspaceId}/projects/${row.projectId}/integrations/approvals`,
      viewer: {
        isRequester,
        canReview:
          row.status === 'PENDING' &&
          !isRequester &&
          !row.decidedByCaller &&
          (environment?.permissions.has('change_request:review') ?? false),
      },
    };
  }

  async list(workspace: AuthorizedWorkspace, userId: string, query: Query): Promise<ApprovalInbox> {
    const repos = createRepositories(this.database.client);
    const workspaceId = workspace.scope.workspaceId;
    const visible = await loadVisibleEnvironments(repos, workspace.membership);
    const ids = (test: (e: VisibleEnvironment) => boolean) =>
      [...visible.values()].filter(test).map((e) => e.environmentId);
    const reviewEnvironmentIds = ids((e) => canReviewKind('SECRET_CHANGE', e));
    const filter = {
      workspaceId,
      userId,
      visibleEnvironmentIds: [...visible.keys()],
      reviewEnvironmentIds,
      grantEnvironmentIds: ids((e) => canReviewKind('ACCESS_GRANT', e)),
      projectId: query.projectId,
    };
    const upTo = query.page * query.pageSize;
    // Integration approvals are seen by their reviewers and by whoever manages integrations.
    const integrationEnvironmentIds = ids(
      (e) =>
        e.permissions.has('change_request:review') || e.projectPermissions.has('integration:read'),
    );
    const integrations = (view: ChangeRequestView) =>
      query.q
        ? Promise.resolve([])
        : repos.approvalInbox.integrationApprovals({
            workspaceId,
            userId,
            statuses: INTEGRATION_STATUSES[view],
            environmentIds:
              view === 'pending_review' ? reviewEnvironmentIds : integrationEnvironmentIds,
            requestedByCaller: view === 'requested',
            projectId: query.projectId,
            take: INTEGRATION_LIMIT,
          });
    const waiting = (rows: InboxIntegrationApproval[]) =>
      rows.filter((r) => r.requestedById !== userId && !r.decidedByCaller);

    const [requests, external, pendingRequests, pendingExternal] = await Promise.all([
      repos.changeRequests.list({ ...filter, view: query.view, q: query.q, skip: 0, take: upTo }),
      integrations(query.view).then((rows) =>
        query.view === 'pending_review' ? waiting(rows) : rows,
      ),
      repos.changeRequests.list({ ...filter, view: 'pending_review', skip: 0, take: 1 }),
      integrations('pending_review').then(waiting),
    ]);
    const summaries = await this.requests.summaries(
      requests.items,
      userId,
      (record) => visible.get(record.environmentId)?.permissions ?? new Set(),
    );
    const workspaceItems = await this.workspaceItems(workspace, userId, query);
    const items: ApprovalInboxItem[] = [
      ...workspaceItems.shown,
      ...summaries.map((s): ApprovalInboxItem => ({
        source: 'change_request',
        id: s.id,
        title: s.title,
        operation: s.kind,
        status: s.status,
        project: s.project,
        environment: s.environment,
        requestedBy: s.requestedBy,
        requiredApprovals: s.requiredApprovals,
        approvals: s.approvals,
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
        link: `/workspaces/${workspaceId}/projects/${s.project.id}/change-requests/${s.id}`,
        viewer: { isRequester: s.viewer.isRequester, canReview: s.viewer.canReview },
      })),
      ...external.map((row) =>
        this.integrationItem(row, workspaceId, userId, visible.get(row.environmentId)),
      ),
    ].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    return {
      items: items.slice(upTo - query.pageSize, upTo),
      page: query.page,
      pageSize: query.pageSize,
      total: requests.total + external.length + workspaceItems.shown.length,
      pendingReview: pendingRequests.total + pendingExternal.length + workspaceItems.waiting,
    };
  }

  /**
   * Requests about the workspace itself, for people who may see its key
   * settings. They belong to no project, so a project filter leaves them out.
   */
  private async workspaceItems(
    workspace: AuthorizedWorkspace,
    userId: string,
    query: Query,
  ): Promise<{ shown: ApprovalInboxItem[]; waiting: number }> {
    const { permissions } = workspace.membership;
    const canManage = permissions.includes('workspace_key:manage');
    if ((!canManage && !permissions.includes('workspace_key:read')) || query.projectId || query.q) {
      return { shown: [], waiting: 0 };
    }
    const workspaceId = workspace.scope.workspaceId;
    const { items } = await this.requests.workspaceRequests.list(
      { principal: { userId }, workspace, requestId: null },
      { page: 1, pageSize: WORKSPACE_LIMIT },
    );
    const inView: Record<ChangeRequestView, (r: (typeof items)[number]) => boolean> = {
      pending_review: (r) => r.viewer.canReview,
      requested: (r) => r.viewer.isRequester,
      approved: (r) => r.status === 'APPROVED' || r.status === 'EXECUTING',
      rejected: (r) => r.status === 'REJECTED',
      expired: (r) => r.status === 'EXPIRED',
      completed: (r) => ['APPLIED', 'CANCELLED', 'FAILED'].includes(r.status),
      all: () => true,
    };
    return {
      waiting: items.filter(inView.pending_review).length,
      shown: items.filter(inView[query.view]).map((r) => ({
        source: 'workspace_request',
        id: r.id,
        title: r.title,
        operation: r.kind,
        status: r.status,
        project: null,
        environment: null,
        requestedBy: r.requestedBy,
        requiredApprovals: r.requiredApprovals,
        approvals: r.approvals,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
        link: `/workspaces/${workspaceId}/security/encryption?request=${r.id}`,
        viewer: { isRequester: r.viewer.isRequester, canReview: r.viewer.canReview },
      })),
    };
  }
}
