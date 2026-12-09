'use client';

import {
  type ChangeRequestComment,
  type ChangeRequestCommentList,
  COLLABORATION_LIMITS,
} from '@envvault/shared';
import { ShieldAlert } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import { ConfirmDialog } from '@/components/feedback/confirm-dialog';
import { StatusBadge } from '@/components/feedback/status-badge';
import { notify } from '@/components/feedback/toast';
import { Button } from '@/components/ui/button';
import { NativeSelect, Textarea } from '@/components/ui/textarea';
import {
  createCommentAction,
  deleteCommentAction,
  setCommentResolvedAction,
  updateCommentAction,
} from './actions';
import { personName, threadComments, when } from './format';
import type { PersonOption } from './reviewer-picker';

/**
 * A comment body exactly as written. It is plain text by contract, so it is
 * rendered as a text node: markup in it shows as characters and is never
 * interpreted.
 */
export function CommentBody({ body }: { body: string }) {
  return (
    <p className="text-sm break-words whitespace-pre-wrap" data-testid="comment-body">
      {body}
    </p>
  );
}

interface Ids {
  workspaceId: string;
  projectId: string;
  changeRequestId: string;
}

function Composer({
  label,
  submitLabel,
  initialBody = '',
  mentionable,
  onSubmit,
  onCancel,
}: {
  label: string;
  submitLabel: string;
  initialBody?: string;
  /** Omitted when editing: mentions are set when a comment is written. */
  mentionable?: readonly PersonOption[];
  onSubmit: (body: string, mentions: string[]) => Promise<string | null>;
  onCancel?: () => void;
}) {
  const id = useId();
  const [body, setBody] = useState(initialBody);
  const [mentions, setMentions] = useState<PersonOption[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const full = mentions.length >= COLLABORATION_LIMITS.maxMentions;
  const candidates = (mentionable ?? []).filter((p) => !mentions.some((m) => m.id === p.id));

  async function submit(event: React.SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    if (body.trim() === '') {
      setError('Write a comment');
      return;
    }
    setPending(true);
    try {
      const problem = await onSubmit(
        body,
        mentions.map((m) => m.id),
      );
      setError(problem);
      if (problem === null) {
        setBody('');
        setMentions([]);
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="flex flex-col gap-2" noValidate onSubmit={(e) => void submit(e)}>
      <label htmlFor={id} className="sr-only">
        {label}
      </label>
      <Textarea
        id={id}
        rows={3}
        value={body}
        maxLength={COLLABORATION_LIMITS.commentMaxLength}
        placeholder={label}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        onChange={(e) => {
          setBody(e.target.value);
        }}
      />
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {mentions.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5" aria-label="People mentioned">
          {mentions.map((person) => (
            <li
              key={person.id}
              className="inline-flex items-center gap-1 rounded-sm border px-1.5 py-px text-xs"
            >
              {personName(person)}
              <button
                type="button"
                className="focus-ring rounded-sm text-muted-foreground hover:text-foreground"
                aria-label={`Remove mention of ${personName(person)}`}
                onClick={() => {
                  setMentions((current) => current.filter((m) => m.id !== person.id));
                }}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {mentionable && candidates.length > 0 ? (
          <NativeSelect
            aria-label="Mention someone"
            value=""
            disabled={pending || full}
            className="h-control-sm w-auto"
            onChange={(e) => {
              const person = candidates.find((p) => p.id === e.target.value);
              if (person) setMentions((current) => [...current, person]);
            }}
          >
            <option value="">Mention someone…</option>
            {candidates.map((person) => (
              <option key={person.id} value={person.id}>
                {personName(person)}
              </option>
            ))}
          </NativeSelect>
        ) : null}
        <span className="ml-auto flex gap-2">
          {onCancel ? (
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
          <Button type="submit" size="sm" disabled={pending} aria-busy={pending}>
            {pending ? 'Saving…' : submitLabel}
          </Button>
        </span>
      </div>
    </form>
  );
}

function Comment({
  ids,
  comment,
  mentionable,
  isReply,
  onChanged,
}: {
  ids: Ids;
  comment: ChangeRequestComment;
  mentionable: readonly PersonOption[];
  isReply: boolean;
  onChanged: () => void;
}) {
  const [mode, setMode] = useState<'view' | 'edit' | 'reply'>('view');
  const [pending, setPending] = useState(false);
  const author = personName(comment.author);
  const deleted = comment.deletedAt !== null || comment.body === null;

  async function setResolved(resolved: boolean) {
    setPending(true);
    try {
      const result = await setCommentResolvedAction(
        ids.workspaceId,
        ids.projectId,
        ids.changeRequestId,
        comment.id,
        resolved,
      );
      if (result.ok) onChanged();
      else notify.error(result.message);
    } finally {
      setPending(false);
    }
  }

  return (
    <article
      aria-label={`Comment by ${author}`}
      className="flex flex-col gap-1.5"
      data-testid="comment"
    >
      <header className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="text-sm font-medium text-foreground">{author}</span>
        <span>{when(comment.createdAt)}</span>
        {comment.editedAt && !deleted ? <span>edited</span> : null}
        {comment.resolvedAt ? (
          <StatusBadge
            tone="success"
            label={`Resolved by ${personName(comment.resolvedBy)}`}
            dot={false}
          />
        ) : null}
      </header>
      {deleted ? (
        <p className="text-sm text-muted-foreground italic">This comment was deleted.</p>
      ) : mode === 'edit' ? (
        <Composer
          label="Edit comment"
          submitLabel="Save"
          initialBody={comment.body ?? ''}
          onCancel={() => {
            setMode('view');
          }}
          onSubmit={async (body) => {
            const result = await updateCommentAction(
              ids.workspaceId,
              ids.projectId,
              ids.changeRequestId,
              comment.id,
              { body },
            );
            if (!result.ok) return result.fieldErrors?.body ?? result.message;
            setMode('view');
            onChanged();
            return null;
          }}
        />
      ) : (
        <CommentBody body={comment.body ?? ''} />
      )}
      {!deleted && comment.mentions.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          Mentions {comment.mentions.map((m) => personName(m)).join(', ')}
        </p>
      ) : null}
      {!deleted && mode === 'view' ? (
        <div className="flex flex-wrap gap-1">
          {isReply ? null : (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setMode('reply');
              }}
            >
              Reply
            </Button>
          )}
          {comment.viewer.canEdit ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setMode('edit');
              }}
            >
              Edit
            </Button>
          ) : null}
          {comment.viewer.canResolve && !isReply ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={pending}
              onClick={() => {
                void setResolved(comment.resolvedAt === null);
              }}
            >
              {comment.resolvedAt ? 'Reopen' : 'Resolve'}
            </Button>
          ) : null}
          {comment.viewer.canDelete ? (
            <ConfirmDialog
              title="Delete this comment?"
              description="The text is removed for everyone. Replies stay."
              confirmLabel="Delete"
              destructive
              onConfirm={async () => {
                const result = await deleteCommentAction(
                  ids.workspaceId,
                  ids.projectId,
                  ids.changeRequestId,
                  comment.id,
                );
                if (!result.ok) {
                  notify.error(result.message);
                  throw new Error(result.message);
                }
                onChanged();
              }}
              trigger={
                <Button variant="ghost" size="sm">
                  Delete
                </Button>
              }
            />
          ) : null}
        </div>
      ) : null}
      {mode === 'reply' ? (
        <div className="ml-4 border-l pl-4">
          <Composer
            label={`Reply to ${author}`}
            submitLabel="Reply"
            mentionable={mentionable}
            onCancel={() => {
              setMode('view');
            }}
            onSubmit={async (body, mentions) => {
              const result = await createCommentAction(
                ids.workspaceId,
                ids.projectId,
                ids.changeRequestId,
                { body, parentId: comment.id, mentions },
              );
              if (!result.ok) return result.fieldErrors?.body ?? result.message;
              setMode('view');
              onChanged();
              return null;
            }}
          />
        </div>
      ) : null}
    </article>
  );
}

/** Discussion of one change request: top level comments with one level of replies. */
export function ChangeRequestComments({
  workspaceId,
  projectId,
  changeRequestId,
  list,
}: Ids & {
  /** Null when the comments could not be loaded. */
  list: ChangeRequestCommentList | null;
}) {
  const router = useRouter();
  const ids = { workspaceId, projectId, changeRequestId };
  const refresh = () => {
    router.refresh();
  };
  const threads = threadComments(list?.items ?? []);

  return (
    <section aria-labelledby="comments-heading" className="rounded-lg border bg-surface">
      <h3 id="comments-heading" className="border-b px-4 py-2.5 text-sm font-semibold">
        Comments{list ? ` (${String(list.items.length)})` : ''}
      </h3>
      <div className="flex flex-col gap-4 px-4 py-3">
        <p className="flex items-start gap-2 rounded-md border border-warning-border bg-warning-subtle px-3 py-2 text-sm">
          <ShieldAlert aria-hidden="true" className="mt-px size-4 shrink-0 text-warning" />
          Comments are stored as plain text and everyone who can see this request can read them.
          Never paste secret values here.
        </p>
        {list === null ? (
          <p role="alert" className="text-sm text-danger">
            The comments could not be loaded. Reload the page to try again.
          </p>
        ) : (
          <>
            {threads.length === 0 ? (
              <p className="text-sm text-muted-foreground">No comments yet.</p>
            ) : (
              <ul className="flex flex-col gap-4" aria-label="Comments">
                {threads.map(({ comment, replies }) => (
                  <li key={comment.id} className="flex flex-col gap-3">
                    <Comment
                      ids={ids}
                      comment={comment}
                      mentionable={list.mentionable}
                      isReply={false}
                      onChanged={refresh}
                    />
                    {replies.length > 0 ? (
                      <ul
                        className="ml-4 flex flex-col gap-3 border-l pl-4"
                        aria-label={`Replies to ${personName(comment.author)}`}
                      >
                        {replies.map((reply) => (
                          <li key={reply.id}>
                            <Comment
                              ids={ids}
                              comment={reply}
                              mentionable={list.mentionable}
                              isReply
                              onChanged={refresh}
                            />
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            <Composer
              label="Add a comment"
              submitLabel="Comment"
              mentionable={list.mentionable}
              onSubmit={async (body, mentions) => {
                const result = await createCommentAction(workspaceId, projectId, changeRequestId, {
                  body,
                  mentions,
                });
                if (!result.ok) return result.fieldErrors?.body ?? result.message;
                refresh();
                return null;
              }}
            />
          </>
        )}
      </div>
    </section>
  );
}
