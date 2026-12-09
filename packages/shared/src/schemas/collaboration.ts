import { z } from 'zod';
import {
  CHANGE_REQUEST_KINDS,
  WORKSPACE_REQUEST_KIND,
  CHANGE_REQUEST_STATUSES,
  SECRET_CHANGE_OPERATIONS,
} from '../domain/change-request.js';
import { secretValueProblem } from '../domain/secrets.js';
import { paginatedSchema, paginationQuerySchema } from './projects.js';
import {
  secretCategorySchema,
  secretDescriptionSchema,
  secretKeySchema,
  secretTagsSchema,
  secretTypeSchema,
} from './secrets.js';

/**
 * Approvals and collaboration (Phase 6): change requests and their reviews,
 * discussion threads, temporary access and secret sharing. Proposed values
 * travel in to the API and are never returned by it; everything a reviewer
 * sees is names, counts and states. See docs/collaboration.
 */

export const COLLABORATION_LIMITS = {
  maxItemsPerRequest: 50,
  defaultRequestTtlDays: 14,
  maxRequestTtlDays: 30,
  maxReviewers: 10,
  commentMaxLength: 4000,
  maxMentions: 10,
  maxCommentsPerRequest: 500,
  /** An approved request that started executing and never finished is failed after this. */
  executingTimeoutMinutes: 15,
  temporaryAccessMinMinutes: 15,
  /** Hard ceiling; a deployment can only lower it (TEMPORARY_ACCESS_MAX_HOURS). */
  temporaryAccessMaxHours: 720,
  temporaryAccessExpiringMinutes: 60,
  shareMinMinutes: 5,
  shareMaxMinutes: 10_080,
  shareMaxRetrievals: 10,
  /** Anonymous links are bearer credentials, so they live shorter and open fewer times. */
  linkShareMaxMinutes: 1440,
  linkShareMaxRetrievals: 3,
  shareTokenPrefix: 'evs_',
} as const;

export const COLLABORATION_ERROR_CODES = {
  /** The environment asks for reviewers, so the change must be an approved request. */
  CHANGE_REQUEST_REQUIRED: 'CHANGE_REQUEST_REQUIRED',
  CHANGE_REQUEST_NOT_EDITABLE: 'CHANGE_REQUEST_NOT_EDITABLE',
  /** The request is not in a state that allows this action. */
  CHANGE_REQUEST_INVALID_STATE: 'CHANGE_REQUEST_INVALID_STATE',
  /** Requesters cannot review their own request. */
  CHANGE_REQUEST_SELF_REVIEW: 'CHANGE_REQUEST_SELF_REVIEW',
  CHANGE_REQUEST_ALREADY_REVIEWED: 'CHANGE_REQUEST_ALREADY_REVIEWED',
  /** The decision named a revision or digest that is no longer the current proposal. */
  CHANGE_REQUEST_STALE: 'CHANGE_REQUEST_STALE',
  CHANGE_REQUEST_NOT_APPROVED: 'CHANGE_REQUEST_NOT_APPROVED',
  CHANGE_REQUEST_EXPIRED: 'CHANGE_REQUEST_EXPIRED',
  /** A variable changed since the proposal was written; revise it and ask again. */
  CHANGE_REQUEST_CONFLICT: 'CHANGE_REQUEST_CONFLICT',
  REVIEWER_NOT_ELIGIBLE: 'REVIEWER_NOT_ELIGIBLE',
  COMMENT_NOT_EDITABLE: 'COMMENT_NOT_EDITABLE',
  COMMENT_LIMIT_REACHED: 'COMMENT_LIMIT_REACHED',
  MENTION_NOT_ALLOWED: 'MENTION_NOT_ALLOWED',
  TEMPORARY_ACCESS_TOO_LONG: 'TEMPORARY_ACCESS_TOO_LONG',
  /** The person already holds this role on the environment. */
  TEMPORARY_ACCESS_EXISTS: 'TEMPORARY_ACCESS_EXISTS',
  TEMPORARY_ACCESS_NOT_ACTIVE: 'TEMPORARY_ACCESS_NOT_ACTIVE',
  /** Expired, revoked, used up or never existed: deliberately indistinguishable. */
  SHARE_NOT_AVAILABLE: 'SHARE_NOT_AVAILABLE',
  SHARE_RECIPIENT_REQUIRED: 'SHARE_RECIPIENT_REQUIRED',
  /** Anonymous links need an explicit confirmation of what they are. */
  SHARE_CONFIRMATION_REQUIRED: 'SHARE_CONFIRMATION_REQUIRED',
  SHARE_AUTHENTICATION_REQUIRED: 'SHARE_AUTHENTICATION_REQUIRED',
  /** This deployment offers no other key provider to change to, or the proposal names the current one. */
  KEY_CHANGE_NOT_AVAILABLE: 'KEY_CHANGE_NOT_AVAILABLE',
  /** The workspace already has a key change waiting or running. */
  KEY_CHANGE_IN_PROGRESS: 'KEY_CHANGE_IN_PROGRESS',
} as const;

const CONTROL = /[\p{Cc}\p{Cf}]/u;
/** Line breaks are kept; every other control or format character is refused. */
const MULTILINE_CONTROL = /[^\P{Cc}\n\r\t]|\p{Cf}/u;
const line = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Use at most ${String(max)} characters`)
    .refine((v) => !CONTROL.test(v), 'Remove control characters');
const prose = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Use at most ${String(max)} characters`)
    .refine((v) => !MULTILINE_CONTROL.test(v), 'Remove control characters');
const userRef = z.object({ id: z.uuid(), email: z.string(), displayName: z.string().nullable() });
const timestamp = z.iso.datetime();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const roleRef = z.object({
  key: z.string(),
  name: z.string(),
  permissions: z.array(z.string()),
});
const environmentRef = z.object({ id: z.uuid(), name: z.string(), isProtected: z.boolean() });
const projectRef = z.object({ id: z.uuid(), name: z.string() });

/* ---------------------------------------------------------- change requests */

export const changeRequestStatusSchema = z.enum(CHANGE_REQUEST_STATUSES);
export const changeRequestKindSchema = z.enum(CHANGE_REQUEST_KINDS);
export const secretChangeOperationSchema = z.enum(SECRET_CHANGE_OPERATIONS);

const metadataPatchSchema = z
  .object({
    key: secretKeySchema.optional(),
    type: secretTypeSchema.optional(),
    description: secretDescriptionSchema.nullable().optional(),
    category: secretCategorySchema.nullable().optional(),
    tags: secretTagsSchema.optional(),
    isRequired: z.boolean().optional(),
    inheritable: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change' });

/**
 * One proposed operation. `expectedRevision` is the revision the author read:
 * applying is refused as a conflict when the variable moved on since.
 */
export const secretChangeItemInputSchema = z
  .discriminatedUnion('operation', [
    z
      .object({
        operation: z.literal('CREATE'),
        key: secretKeySchema,
        value: z.string(),
        type: secretTypeSchema.default('SECRET'),
        description: secretDescriptionSchema.optional(),
        category: secretCategorySchema.optional(),
        tags: secretTagsSchema.default([]),
        isRequired: z.boolean().default(false),
        inheritable: z.boolean().default(false),
      })
      .strict(),
    z
      .object({
        operation: z.literal('UPDATE'),
        secretId: z.uuid(),
        expectedRevision: z.number().int().min(1),
        value: z.string(),
        changeReason: line(500).optional(),
      })
      .strict(),
    z
      .object({
        operation: z.literal('DELETE'),
        secretId: z.uuid(),
        expectedRevision: z.number().int().min(1),
      })
      .strict(),
    z.object({ operation: z.literal('RESTORE'), secretId: z.uuid() }).strict(),
    z
      .object({
        operation: z.literal('ROLLBACK'),
        secretId: z.uuid(),
        expectedRevision: z.number().int().min(1),
        versionId: z.uuid(),
        changeReason: line(500).optional(),
      })
      .strict(),
    z
      .object({
        operation: z.literal('METADATA'),
        secretId: z.uuid(),
        expectedRevision: z.number().int().min(1),
        patch: metadataPatchSchema,
      })
      .strict(),
  ])
  .superRefine((item, ctx) => {
    if (item.operation !== 'CREATE') return;
    const problem = secretValueProblem(item.type, item.value);
    if (problem) ctx.addIssue({ code: 'custom', path: ['value'], message: problem });
    if (item.inheritable && item.type === 'SECRET') {
      ctx.addIssue({
        code: 'custom',
        path: ['inheritable'],
        message: 'Secret values are never inherited; use another type or turn inheritance off',
      });
    }
  });
export type SecretChangeItemInput = z.input<typeof secretChangeItemInputSchema>;

const itemsSchema = z
  .array(secretChangeItemInputSchema)
  .min(1, 'Add at least one change')
  .max(
    COLLABORATION_LIMITS.maxItemsPerRequest,
    `Use at most ${String(COLLABORATION_LIMITS.maxItemsPerRequest)} changes per request`,
  );

const snapshotRestoreSchema = z
  .object({
    snapshotId: z.uuid(),
    /** Delete live variables created after the snapshot (exact restore). */
    removeAdded: z.boolean().default(true),
    changeReason: line(500).optional(),
  })
  .strict();

const reviewerIds = z
  .array(z.uuid())
  .max(COLLABORATION_LIMITS.maxReviewers)
  .transform((ids) => [...new Set(ids)]);

const requestBase = {
  title: line(200).min(1, 'Enter a title'),
  description: prose(5000).optional(),
  /** People asked to review. Anyone eligible may still decide. */
  reviewerIds: reviewerIds.default([]),
  expiresInDays: z
    .number()
    .int()
    .min(1)
    .max(COLLABORATION_LIMITS.maxRequestTtlDays)
    .default(COLLABORATION_LIMITS.defaultRequestTtlDays),
  /** False keeps the request a draft that only its author sees as editable. */
  submit: z.boolean().default(true),
};

export const createChangeRequestInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('SECRET_CHANGE'), ...requestBase, items: itemsSchema }).strict(),
  z
    .object({
      kind: z.literal('SNAPSHOT_RESTORE'),
      ...requestBase,
      snapshot: snapshotRestoreSchema,
    })
    .strict(),
]);
export type CreateChangeRequestInput = z.input<typeof createChangeRequestInputSchema>;

/**
 * Revises a request. Replacing `items` or `snapshot` makes a new revision,
 * which discards every earlier approval and sends the request back to review.
 */
export const updateChangeRequestInputSchema = z
  .object({
    title: line(200).min(1).optional(),
    description: prose(5000).nullable().optional(),
    items: itemsSchema.optional(),
    snapshot: snapshotRestoreSchema.optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to update' });
export type UpdateChangeRequestInput = z.input<typeof updateChangeRequestInputSchema>;

/**
 * A review names the revision and digest the reviewer looked at, so an
 * approval can never land on a proposal that changed underneath it.
 */
export const reviewChangeRequestInputSchema = z
  .object({
    revision: z.number().int().min(1),
    proposalDigest: digest,
    comment: prose(2000).optional(),
  })
  .strict();
export type ReviewChangeRequestInput = z.input<typeof reviewChangeRequestInputSchema>;

export const setReviewersInputSchema = z.object({ reviewerIds }).strict();
export type SetReviewersInput = z.input<typeof setReviewersInputSchema>;

export const applyChangeRequestInputSchema = z
  .object({ revision: z.number().int().min(1), proposalDigest: digest })
  .strict();
export type ApplyChangeRequestInput = z.input<typeof applyChangeRequestInputSchema>;

export const changeRequestItemSchema = z.object({
  id: z.uuid(),
  operation: secretChangeOperationSchema,
  key: z.string(),
  secretId: z.uuid().nullable(),
  type: secretTypeSchema.nullable(),
  /** Whether applying writes a new value version. The value is never returned. */
  changesValue: z.boolean(),
  expectedRevision: z.number().int().nullable(),
  /** For a rollback: the version number whose value comes back. */
  targetVersion: z.number().int().nullable(),
  /** Names of the metadata fields the item sets. */
  metadataFields: z.array(z.string()),
  renamedTo: z.string().nullable(),
});
export type ChangeRequestItem = z.infer<typeof changeRequestItemSchema>;

export const changeDecisionSchema = z.object({
  id: z.uuid(),
  reviewer: userRef,
  decision: z.enum(['APPROVED', 'REJECTED']),
  comment: z.string().nullable(),
  revision: z.number().int(),
  /** False once the proposal moved to a later revision. */
  current: z.boolean(),
  createdAt: timestamp,
});
export type ChangeDecision = z.infer<typeof changeDecisionSchema>;

export const changeRequestSummarySchema = z.object({
  id: z.uuid(),
  kind: changeRequestKindSchema,
  status: changeRequestStatusSchema,
  title: z.string(),
  description: z.string().nullable(),
  revision: z.number().int(),
  proposalDigest: digest,
  workspaceId: z.uuid(),
  project: projectRef,
  environment: environmentRef,
  requestedBy: userRef,
  requiredApprovals: z.number().int(),
  /** Approvals of the current revision by people who are still eligible. */
  approvals: z.number().int(),
  /** Counts per operation and the affected names. Never values. */
  summary: z.object({
    counts: z.record(z.string(), z.number().int()),
    keys: z.array(z.string()),
    truncated: z.boolean(),
  }),
  commentCount: z.number().int(),
  expiresAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
  submittedAt: timestamp.nullable(),
  appliedAt: timestamp.nullable(),
  closedAt: timestamp.nullable(),
  viewer: z.object({
    isRequester: z.boolean(),
    isAssigned: z.boolean(),
    hasDecided: z.boolean(),
    canReview: z.boolean(),
    canApply: z.boolean(),
    canCancel: z.boolean(),
    canEdit: z.boolean(),
  }),
});
export type ChangeRequestSummary = z.infer<typeof changeRequestSummarySchema>;

export const changeRequestSchema = changeRequestSummarySchema.extend({
  items: z.array(changeRequestItemSchema),
  snapshot: z
    .object({ snapshotId: z.uuid(), name: z.string().nullable(), removeAdded: z.boolean() })
    .nullable(),
  access: z
    .object({
      user: userRef,
      role: roleRef,
      durationMinutes: z.number().int(),
      reason: z.string(),
    })
    .nullable(),
  /** The rotation a SECRET_ROTATION request releases when approved. */
  rotation: z.object({ rotationId: z.uuid() }).nullable(),
  reviewers: z.array(
    z.object({
      user: userRef,
      assignedAt: timestamp,
      /** Their decision on the current revision, if any. */
      decision: z.enum(['APPROVED', 'REJECTED']).nullable(),
      eligible: z.boolean(),
    }),
  ),
  decisions: z.array(changeDecisionSchema),
  appliedBy: userRef.nullable(),
  /** What happened when it ran: a code and counts, never values. */
  outcome: z
    .object({
      code: z.string().nullable(),
      message: z.string().nullable(),
      applied: z.number().int().nullable(),
      conflicts: z.array(z.string()),
    })
    .nullable(),
});
export type ChangeRequest = z.infer<typeof changeRequestSchema>;

export const CHANGE_REQUEST_VIEWS = [
  'pending_review',
  'requested',
  'approved',
  'rejected',
  'expired',
  'completed',
  'all',
] as const;
export const changeRequestViewSchema = z.enum(CHANGE_REQUEST_VIEWS);
export type ChangeRequestView = z.infer<typeof changeRequestViewSchema>;

export const listChangeRequestsQuerySchema = paginationQuerySchema.extend({
  view: changeRequestViewSchema.default('all'),
  environmentId: z.uuid().optional(),
  q: z.string().trim().max(100).optional(),
});
export type ListChangeRequestsQuery = z.input<typeof listChangeRequestsQuerySchema>;

export const changeRequestListSchema = paginatedSchema(changeRequestSummarySchema);
export type ChangeRequestList = z.infer<typeof changeRequestListSchema>;

/* ------------------------------------------------------ workspace requests */

export const WORKSPACE_KEY_PROVIDERS = ['PLATFORM', 'VAULT_TRANSIT'] as const;
export const workspaceKeyProviderSchema = z.enum(WORKSPACE_KEY_PROVIDERS);
export type WorkspaceKeyProvider = z.infer<typeof workspaceKeyProviderSchema>;

/**
 * A proposed change of the key that protects a workspace. `settings` are
 * checked by the provider they are for; a credential in them is stored
 * encrypted and never returned.
 */
export const createWorkspaceKeyChangeInputSchema = z
  .object({
    provider: workspaceKeyProviderSchema,
    settings: z.record(z.string(), z.unknown()).default({}),
    reason: z.string().trim().min(1, 'Say why the key changes').max(500),
  })
  .strict();
export type CreateWorkspaceKeyChangeInput = z.input<typeof createWorkspaceKeyChangeInputSchema>;

/**
 * A change request that belongs to the workspace itself. It has no project,
 * no environment and no items; `project` and `environment` are present and
 * null, so code that narrows on `kind` gets the right shape.
 */
export const workspaceChangeRequestSchema = z.object({
  id: z.uuid(),
  kind: z.literal(WORKSPACE_REQUEST_KIND),
  status: changeRequestStatusSchema,
  title: z.string(),
  description: z.string().nullable(),
  revision: z.number().int(),
  proposalDigest: digest,
  workspaceId: z.uuid(),
  project: z.null(),
  environment: z.null(),
  requestedBy: userRef,
  requiredApprovals: z.number().int(),
  approvals: z.number().int(),
  /** What is proposed: a provider and settings that are not secret. Never a credential. */
  keyChange: z.object({
    provider: workspaceKeyProviderSchema,
    settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  }),
  /**
   * Set when nobody else could decide: the change runs at this time unless
   * it is cancelled, or someone who gained the permission decides first.
   */
  executeAfter: timestamp.nullable(),
  decisions: z.array(changeDecisionSchema),
  appliedBy: userRef.nullable(),
  outcome: z.object({ code: z.string().nullable(), message: z.string().nullable() }).nullable(),
  expiresAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
  submittedAt: timestamp.nullable(),
  appliedAt: timestamp.nullable(),
  closedAt: timestamp.nullable(),
  viewer: z.object({
    isRequester: z.boolean(),
    hasDecided: z.boolean(),
    canReview: z.boolean(),
    canCancel: z.boolean(),
  }),
});
export type WorkspaceChangeRequest = z.infer<typeof workspaceChangeRequestSchema>;

export const workspaceChangeRequestListSchema = paginatedSchema(workspaceChangeRequestSchema);
export type WorkspaceChangeRequestList = z.infer<typeof workspaceChangeRequestListSchema>;

/**
 * Any change request, told apart by `kind`. The four kinds about an
 * environment keep `project` and `environment` required, exactly as
 * {@link changeRequestSchema} always had them; only the workspace kind has
 * them null.
 */
export const anyChangeRequestSchema = z.discriminatedUnion('kind', [
  changeRequestSchema,
  workspaceChangeRequestSchema,
]);
export type AnyChangeRequest = z.infer<typeof anyChangeRequestSchema>;

/* -------------------------------------------------------------------- inbox */

/** One row of the workspace inbox about an environment: a change request or an integration approval. */
const environmentInboxItemSchema = z.object({
  source: z.enum(['change_request', 'integration']),
  id: z.uuid(),
  title: z.string(),
  /** What is asked for, e.g. SECRET_CHANGE, ACCESS_GRANT, SYNC_RUN. */
  operation: z.string(),
  status: changeRequestStatusSchema,
  project: projectRef,
  environment: environmentRef,
  requestedBy: userRef.nullable(),
  requiredApprovals: z.number().int(),
  approvals: z.number().int(),
  createdAt: timestamp,
  expiresAt: timestamp.nullable(),
  /** Where the request opens inside the app. */
  link: z.string(),
  viewer: z.object({ isRequester: z.boolean(), canReview: z.boolean() }),
});

/** A request about the workspace itself in the inbox: no project and no environment. */
const workspaceInboxItemSchema = environmentInboxItemSchema.extend({
  source: z.literal('workspace_request'),
  project: z.null(),
  environment: z.null(),
});

/** One row of the workspace inbox, told apart by `source`. */
export const approvalInboxItemSchema = z.discriminatedUnion('source', [
  environmentInboxItemSchema,
  workspaceInboxItemSchema,
]);
export type ApprovalInboxItem = z.infer<typeof approvalInboxItemSchema>;

export const approvalInboxQuerySchema = paginationQuerySchema.extend({
  view: changeRequestViewSchema.default('pending_review'),
  projectId: z.uuid().optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(50).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});
export type ApprovalInboxQuery = z.input<typeof approvalInboxQuerySchema>;

export const approvalInboxSchema = paginatedSchema(approvalInboxItemSchema).extend({
  /** How many requests wait for the caller, whatever view is shown. */
  pendingReview: z.number().int(),
});
export type ApprovalInbox = z.infer<typeof approvalInboxSchema>;

/* ----------------------------------------------------------------- comments */

const mentionIds = z
  .array(z.uuid())
  .max(COLLABORATION_LIMITS.maxMentions)
  .transform((ids) => [...new Set(ids)]);

export const createCommentInputSchema = z
  .object({
    body: prose(COLLABORATION_LIMITS.commentMaxLength).min(1, 'Write a comment'),
    /** A top level comment to reply to. Replies do not nest further. */
    parentId: z.uuid().optional(),
    mentions: mentionIds.default([]),
  })
  .strict();
export type CreateCommentInput = z.input<typeof createCommentInputSchema>;

export const updateCommentInputSchema = z
  .object({ body: prose(COLLABORATION_LIMITS.commentMaxLength).min(1, 'Write a comment') })
  .strict();
export type UpdateCommentInput = z.input<typeof updateCommentInputSchema>;

/**
 * Comment bodies are plain text. Clients render them as text nodes; the API
 * never returns markup and never interprets any.
 */
export const changeRequestCommentSchema = z.object({
  id: z.uuid(),
  parentId: z.uuid().nullable(),
  author: userRef.nullable(),
  /** Null once deleted. */
  body: z.string().nullable(),
  mentions: z.array(userRef),
  resolvedAt: timestamp.nullable(),
  resolvedBy: userRef.nullable(),
  editedAt: timestamp.nullable(),
  deletedAt: timestamp.nullable(),
  createdAt: timestamp,
  viewer: z.object({ canEdit: z.boolean(), canDelete: z.boolean(), canResolve: z.boolean() }),
});
export type ChangeRequestComment = z.infer<typeof changeRequestCommentSchema>;

export const changeRequestCommentListSchema = z.object({
  items: z.array(changeRequestCommentSchema),
  /** People who can see this request and so can be mentioned. */
  mentionable: z.array(userRef),
});
export type ChangeRequestCommentList = z.infer<typeof changeRequestCommentListSchema>;

export const changeRequestActivitySchema = z.object({
  items: z.array(
    z.object({
      id: z.uuid(),
      action: z.string(),
      outcome: z.enum(['SUCCESS', 'DENIED', 'FAILURE']),
      actor: z.object({ email: z.string(), displayName: z.string().nullable() }).nullable(),
      occurredAt: timestamp,
      /** Revision, decision and similar. Never values. */
      detail: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
    }),
  ),
});
export type ChangeRequestActivity = z.infer<typeof changeRequestActivitySchema>;

/* --------------------------------------------------------- temporary access */

const durationMinutes = z
  .number()
  .int()
  .min(
    COLLABORATION_LIMITS.temporaryAccessMinMinutes,
    `Grant at least ${String(COLLABORATION_LIMITS.temporaryAccessMinMinutes)} minutes`,
  )
  .max(COLLABORATION_LIMITS.temporaryAccessMaxHours * 60);
const roleKey = z.string().trim().min(1).max(64);

export const grantTemporaryAccessInputSchema = z
  .object({
    workspaceMembershipId: z.uuid(),
    roleKey,
    durationMinutes,
    reason: prose(1000).min(1, 'Say why this access is needed'),
  })
  .strict();
export type GrantTemporaryAccessInput = z.input<typeof grantTemporaryAccessInputSchema>;

/** Asking for access for oneself. Someone who could grant it decides. */
export const requestTemporaryAccessInputSchema = z
  .object({
    roleKey,
    durationMinutes,
    reason: prose(1000).min(1, 'Say why you need this access'),
    reviewerIds: reviewerIds.default([]),
  })
  .strict();
export type RequestTemporaryAccessInput = z.input<typeof requestTemporaryAccessInputSchema>;

export const TEMPORARY_ACCESS_STATUSES = ['ACTIVE', 'EXPIRED', 'REVOKED'] as const;
export const temporaryAccessStatusSchema = z.enum(TEMPORARY_ACCESS_STATUSES);

export const temporaryAccessGrantSchema = z.object({
  id: z.uuid(),
  status: temporaryAccessStatusSchema,
  user: userRef,
  role: roleRef,
  project: projectRef,
  environment: environmentRef,
  reason: z.string(),
  grantedBy: userRef.nullable(),
  /** The approved request this grant came from, when it needed one. */
  changeRequestId: z.uuid().nullable(),
  createdAt: timestamp,
  expiresAt: timestamp,
  revokedAt: timestamp.nullable(),
  revokedBy: userRef.nullable(),
  /** Zero once expired or revoked. */
  remainingSeconds: z.number().int().nonnegative(),
  viewer: z.object({ isRecipient: z.boolean(), canRevoke: z.boolean() }),
});
export type TemporaryAccessGrant = z.infer<typeof temporaryAccessGrantSchema>;

export const listTemporaryAccessQuerySchema = paginationQuerySchema.extend({
  status: z.enum(['active', 'expired', 'revoked', 'all']).default('active'),
  projectId: z.uuid().optional(),
  environmentId: z.uuid().optional(),
});
export type ListTemporaryAccessQuery = z.input<typeof listTemporaryAccessQuerySchema>;

export const temporaryAccessListSchema = paginatedSchema(temporaryAccessGrantSchema);
export type TemporaryAccessList = z.infer<typeof temporaryAccessListSchema>;

/** What the grant form needs for one environment. */
export const temporaryAccessOptionsSchema = z.object({
  environment: environmentRef,
  roles: z.array(roleRef.extend({ description: z.string().nullable() })),
  maxDurationMinutes: z.number().int(),
  /** Whether the caller may grant directly, or can only ask. */
  canGrant: z.boolean(),
  members: z.array(z.object({ workspaceMembershipId: z.uuid(), user: userRef })),
});
export type TemporaryAccessOptions = z.infer<typeof temporaryAccessOptionsSchema>;

/* ------------------------------------------------------------ secret shares */

export const SECRET_SHARE_MODES = ['RECIPIENT', 'LINK'] as const;
export const secretShareModeSchema = z.enum(SECRET_SHARE_MODES);
export const SECRET_SHARE_STATUSES = ['ACTIVE', 'EXPIRED', 'REVOKED', 'EXHAUSTED'] as const;
export const secretShareStatusSchema = z.enum(SECRET_SHARE_STATUSES);

/**
 * A share of one immutable version. The default is a named, signed in
 * recipient, which needs no token at all. LINK creates a bearer token;
 * without `requireAuthentication` anyone holding it can read the value, so
 * that combination must be confirmed explicitly.
 */
export const createSecretShareInputSchema = z
  .object({
    mode: secretShareModeSchema.default('RECIPIENT'),
    recipientMembershipId: z.uuid().optional(),
    /** Defaults to the current version. */
    versionId: z.uuid().optional(),
    expiresInMinutes: z
      .number()
      .int()
      .min(COLLABORATION_LIMITS.shareMinMinutes)
      .max(COLLABORATION_LIMITS.shareMaxMinutes),
    maxRetrievals: z.number().int().min(1).max(COLLABORATION_LIMITS.shareMaxRetrievals).default(1),
    requireAuthentication: z.boolean().default(true),
    confirmAnonymous: z.boolean().default(false),
    note: line(500).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.mode === 'RECIPIENT') {
      if (!v.recipientMembershipId) {
        ctx.addIssue({
          code: 'custom',
          path: ['recipientMembershipId'],
          message: 'Choose who receives this value',
        });
      }
      if (!v.requireAuthentication) {
        ctx.addIssue({
          code: 'custom',
          path: ['requireAuthentication'],
          message: 'A named recipient always signs in',
        });
      }
      return;
    }
    if (v.recipientMembershipId) {
      ctx.addIssue({
        code: 'custom',
        path: ['recipientMembershipId'],
        message: 'A link has no named recipient',
      });
    }
    if (v.requireAuthentication) return;
    if (v.expiresInMinutes > COLLABORATION_LIMITS.linkShareMaxMinutes) {
      ctx.addIssue({
        code: 'custom',
        path: ['expiresInMinutes'],
        message: 'An anonymous link lasts at most 24 hours',
      });
    }
    if (v.maxRetrievals > COLLABORATION_LIMITS.linkShareMaxRetrievals) {
      ctx.addIssue({
        code: 'custom',
        path: ['maxRetrievals'],
        message: `An anonymous link opens at most ${String(COLLABORATION_LIMITS.linkShareMaxRetrievals)} times`,
      });
    }
  });
export type CreateSecretShareInput = z.input<typeof createSecretShareInputSchema>;

export const secretShareSchema = z.object({
  id: z.uuid(),
  mode: secretShareModeSchema,
  status: secretShareStatusSchema,
  secret: z.object({ id: z.uuid(), key: z.string() }),
  environmentId: z.uuid(),
  version: z.number().int(),
  recipient: userRef.nullable(),
  requireAuthentication: z.boolean(),
  maxRetrievals: z.number().int(),
  retrievalCount: z.number().int(),
  note: z.string().nullable(),
  createdBy: userRef.nullable(),
  createdAt: timestamp,
  expiresAt: timestamp,
  revokedAt: timestamp.nullable(),
  lastRetrievedAt: timestamp.nullable(),
  viewer: z.object({ canRevoke: z.boolean() }),
});
export type SecretShare = z.infer<typeof secretShareSchema>;

/** The only response that ever carries a link token, once, to its creator. */
export const createdSecretShareSchema = secretShareSchema.extend({
  token: z.string().nullable(),
  /** App path with the token in the fragment, so it never reaches a server log. */
  path: z.string(),
});
export type CreatedSecretShare = z.infer<typeof createdSecretShareSchema>;

export const secretShareListSchema = paginatedSchema(secretShareSchema);
export type SecretShareList = z.infer<typeof secretShareListSchema>;

export const listSecretSharesQuerySchema = paginationQuerySchema.extend({
  status: z.enum(['active', 'inactive', 'all']).default('all'),
  secretId: z.uuid().optional(),
});
export type ListSecretSharesQuery = z.input<typeof listSecretSharesQuerySchema>;

export const secretShareAccessSchema = z.object({
  id: z.uuid(),
  outcome: z.enum(['RETRIEVED', 'REFUSED']),
  /** Why a refusal happened, e.g. EXPIRED. Null for a retrieval. */
  reason: z.string().nullable(),
  user: userRef.nullable(),
  createdAt: timestamp,
});
export type SecretShareAccess = z.infer<typeof secretShareAccessSchema>;

export const secretShareDetailSchema = secretShareSchema.extend({
  accesses: z.array(secretShareAccessSchema),
});
export type SecretShareDetail = z.infer<typeof secretShareDetailSchema>;

export const receivedShareSchema = z.object({
  id: z.uuid(),
  status: secretShareStatusSchema,
  secretKey: z.string(),
  workspace: z.object({ id: z.uuid(), name: z.string() }),
  sharedBy: userRef.nullable(),
  note: z.string().nullable(),
  createdAt: timestamp,
  expiresAt: timestamp,
  remainingRetrievals: z.number().int().nonnegative(),
});
export type ReceivedShare = z.infer<typeof receivedShareSchema>;

export const receivedShareListSchema = z.object({ items: z.array(receivedShareSchema) });
export type ReceivedShareList = z.infer<typeof receivedShareListSchema>;

export const shareTokenInputSchema = z
  .object({
    token: z
      .string()
      .regex(/^evs_[A-Za-z0-9_-]{43}$/, 'This link is not valid')
      .max(64),
  })
  .strict();
export type ShareTokenInput = z.input<typeof shareTokenInputSchema>;

/** What a link says about itself before anything is revealed. No names. */
export const shareLinkStatusSchema = z.object({
  requiresAuthentication: z.boolean(),
  expiresAt: timestamp,
  remainingRetrievals: z.number().int().nonnegative(),
});
export type ShareLinkStatus = z.infer<typeof shareLinkStatusSchema>;

/** The one response that carries a shared value. Never cacheable. */
export const retrievedShareSchema = z.object({
  shareId: z.uuid(),
  key: z.string(),
  type: secretTypeSchema,
  version: z.number().int(),
  value: z.string(),
  remainingRetrievals: z.number().int().nonnegative(),
  expiresAt: timestamp,
});
export type RetrievedShare = z.infer<typeof retrievedShareSchema>;

/* ------------------------------------------------------------ small answers */

export const reviewerOptionsQuerySchema = z.object({
  kind: changeRequestKindSchema.default('SECRET_CHANGE'),
});
export type ReviewerOptionsQuery = z.input<typeof reviewerOptionsQuerySchema>;

/** People who could review a request of one kind on one environment. */
export const reviewerOptionsSchema = z.object({ items: z.array(userRef) });
export type ReviewerOptions = z.infer<typeof reviewerOptionsSchema>;

/** Asking for access creates a change request; this says which one. */
export const requestedTemporaryAccessSchema = z.object({ changeRequestId: z.uuid() });
export type RequestedTemporaryAccess = z.infer<typeof requestedTemporaryAccessSchema>;

/** People a value can be shared with from one environment. */
export const shareRecipientOptionsSchema = z.object({
  items: z.array(z.object({ workspaceMembershipId: z.uuid(), user: userRef })),
});
export type ShareRecipientOptions = z.infer<typeof shareRecipientOptionsSchema>;
