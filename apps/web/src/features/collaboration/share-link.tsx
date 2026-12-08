'use client';

import {
  API_BASE_PATH,
  type RetrievedShare,
  retrievedShareSchema,
  type ShareLinkStatus,
  shareLinkStatusSchema,
  shareTokenInputSchema,
} from '@envvault/shared';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { LoadingSkeleton } from '@/components/feedback/states';
import { Button } from '@/components/ui/button';
import { when } from './format';
import { retrievalsLeft, RevealedValue, useEphemeralValue } from './shared-value';

/** The API gives one answer for every link that cannot be opened, and so does this page. */
export const DEAD_LINK_MESSAGE =
  'This link is not available. It may have expired, been revoked or already been used. Ask the sender for a new one.';
const BUSY_MESSAGE = 'Too many attempts. Wait a minute, then open the link again.';
const FAILED_MESSAGE = 'The link could not be checked right now. Try again in a moment.';

type View =
  | { kind: 'loading' }
  | { kind: 'missing' }
  | { kind: 'problem'; message: string }
  | { kind: 'ready'; status: ShareLinkStatus }
  | { kind: 'done'; remaining: number };

/**
 * Reads the token from the URL fragment, which browsers never send to a
 * server or in a Referer header, and takes it out of the address bar at once.
 */
function takeToken(): string | null {
  const fragment = window.location.hash.slice(1);
  if (fragment) {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }
  const parsed = shareTokenInputSchema.safeParse({ token: fragment });
  return parsed.success ? parsed.data.token : null;
}

async function post(url: string, token: string, sameOrigin: boolean): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ token }),
    cache: 'no-store',
    credentials: sameOrigin ? 'same-origin' : 'omit',
    referrerPolicy: 'no-referrer',
  });
}

function problemFor(status: number): string {
  if (status === 404 || status === 400) return DEAD_LINK_MESSAGE;
  if (status === 429) return BUSY_MESSAGE;
  return FAILED_MESSAGE;
}

/**
 * Opens a share link. The token lives in a ref for the life of this page and
 * nowhere else: not in storage, not in a query string, not in any log. The
 * link is inspected first, which uses nothing up, and the value is fetched
 * only on an explicit click, so link previews and scanners cannot burn it.
 * The value comes straight from the API (or the no-store route for links
 * that need a sign in) into component state and is dropped when the page is
 * hidden or left.
 */
export function ShareLink({ apiUrl, signedIn }: { apiUrl: string; signedIn: boolean }) {
  const token = useRef<string | null>(null);
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [share, setShare] = useEphemeralValue<RetrievedShare>();
  const [pending, setPending] = useState(false);

  useEffect(() => {
    const run = { cancelled: false };
    const taken = takeToken() ?? token.current;
    token.current = taken;
    if (!taken) {
      // Deferred so the state change does not happen while the effect runs.
      queueMicrotask(() => {
        if (!run.cancelled) setView({ kind: 'missing' });
      });
      return;
    }
    void post(`${apiUrl}${API_BASE_PATH}/share-links/inspect`, taken, false)
      .then(async (response) => {
        const body: unknown = response.ok ? await response.json() : null;
        if (run.cancelled) return;
        if (!response.ok) {
          setView({ kind: 'problem', message: problemFor(response.status) });
          return;
        }
        const status = shareLinkStatusSchema.safeParse(body);
        setView(
          status.success
            ? { kind: 'ready', status: status.data }
            : { kind: 'problem', message: FAILED_MESSAGE },
        );
      })
      .catch(() => {
        if (!run.cancelled) setView({ kind: 'problem', message: FAILED_MESSAGE });
      });
    return () => {
      run.cancelled = true;
    };
  }, [apiUrl]);

  async function reveal(requiresAuthentication: boolean) {
    const held = token.current;
    if (!held) return;
    setPending(true);
    try {
      const response = requiresAuthentication
        ? await post('/api/share-links/retrieve', held, true)
        : await post(`${apiUrl}${API_BASE_PATH}/share-links/retrieve`, held, false);
      if (!response.ok) {
        setView({
          kind: 'problem',
          message:
            response.status === 401
              ? 'Your session has ended. Sign in, then open the link again.'
              : problemFor(response.status),
        });
        return;
      }
      const retrieved = retrievedShareSchema.safeParse(await response.json());
      if (!retrieved.success) {
        setView({ kind: 'problem', message: FAILED_MESSAGE });
        return;
      }
      token.current = null;
      setView({ kind: 'done', remaining: retrieved.data.remainingRetrievals });
      setShare(retrieved.data);
    } catch {
      setView({ kind: 'problem', message: FAILED_MESSAGE });
    } finally {
      setPending(false);
    }
  }

  if (view.kind === 'loading') {
    return <LoadingSkeleton variant="text" rows={3} label="Checking the link…" />;
  }

  if (view.kind === 'missing') {
    return (
      <p className="text-sm text-muted-foreground">
        Open the complete link you were sent. This page shows nothing without it.
      </p>
    );
  }

  if (view.kind === 'problem') {
    return (
      <p
        role="alert"
        className="rounded-md border border-danger-border bg-danger-subtle px-3 py-2 text-sm text-danger"
      >
        {view.message}
      </p>
    );
  }

  if (view.kind === 'done') {
    return share ? (
      <div className="flex flex-col gap-3">
        <RevealedValue label={share.key} value={share.value} />
        <p className="text-xs text-muted-foreground" role="status">
          {retrievalsLeft(view.remaining)} Copy the value now: it leaves this page after a minute,
          or as soon as you switch away, and it is not stored anywhere in this browser.
        </p>
        <div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setShare(null);
            }}
          >
            Clear now
          </Button>
        </div>
      </div>
    ) : (
      <p role="status" className="text-sm text-muted-foreground">
        The value was cleared from this page.{' '}
        {view.remaining > 0
          ? 'Open the link again to see it once more.'
          : 'The link has been used up.'}
      </p>
    );
  }

  const { status } = view;
  const mustSignIn = status.requiresAuthentication && !signedIn;
  return (
    <div className="flex flex-col gap-5">
      <dl className="grid gap-2 rounded-md border bg-surface-muted p-3 text-sm sm:grid-cols-[8rem_1fr]">
        <dt className="text-muted-foreground">Expires</dt>
        <dd>{when(status.expiresAt)}</dd>
        <dt className="text-muted-foreground">Retrievals left</dt>
        <dd>{status.remainingRetrievals}</dd>
        <dt className="text-muted-foreground">Sign in</dt>
        <dd>{status.requiresAuthentication ? 'Required' : 'Not required'}</dd>
      </dl>
      {mustSignIn ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm">
            This link only opens for a signed in member of the workspace it came from. Sign in, then
            open the link again.
          </p>
          <Button asChild>
            <Link href="/login">Sign in</Link>
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">
            Revealing uses up one retrieval. Make sure nobody else can see your screen.
          </p>
          <Button
            disabled={pending || status.remainingRetrievals === 0}
            aria-busy={pending}
            onClick={() => {
              void reveal(status.requiresAuthentication);
            }}
          >
            {pending ? 'Revealing…' : 'Reveal value'}
          </Button>
        </div>
      )}
    </div>
  );
}
