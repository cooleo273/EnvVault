'use client';

import type { RetrievedShare } from '@envvault/shared';
import { CopyIcon, EyeIcon, EyeOffIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { notify } from '@/components/feedback/toast';
import { copyToClipboard } from '@/components/forms/clipboard';
import { SECRET_MASK } from '@/components/forms/secret-masked-field';
import { Button } from '@/components/ui/button';
import type { SecretActionResult } from '@/features/secrets/action-helpers';

/** How long a retrieved value stays on the page. */
export const SHARED_VALUE_LIFETIME_MS = 60_000;

/**
 * Keeps a retrieved value in component state only and drops it after
 * `lifetimeMs`, when the tab is hidden, when the page is left and when the
 * component unmounts. Nothing is written to storage, the URL or a cache.
 */
export function useEphemeralValue<T>(lifetimeMs: number = SHARED_VALUE_LIFETIME_MS) {
  const [value, setValue] = useState<T | null>(null);
  const held = value !== null;

  useEffect(() => {
    if (!held) return;
    const clear = () => {
      setValue(null);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') clear();
    };
    const timer = setTimeout(clear, lifetimeMs);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', clear);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', clear);
    };
  }, [held, lifetimeMs]);

  useEffect(
    () => () => {
      setValue(null);
    },
    [],
  );

  return [value, setValue] as const;
}

/** A retrieved value, masked until the reader asks to see it. */
export function RevealedValue({ label, value }: { label: string; value: string }) {
  const [shown, setShown] = useState(false);
  return (
    <div
      role="group"
      aria-label={label}
      className="flex items-start gap-2 rounded-md border bg-surface px-3 py-2"
    >
      <span className="min-w-0 flex-1 py-1 font-mono text-xs">
        {shown ? (
          <code className="break-all whitespace-pre-wrap" data-testid="shared-value">
            {value}
          </code>
        ) : (
          <span aria-label="Value hidden" className="text-muted-foreground">
            {SECRET_MASK}
          </span>
        )}
      </span>
      <div className="flex shrink-0 items-center gap-0.5">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-pressed={shown}
          aria-label={shown ? `Hide ${label}` : `Show ${label}`}
          onClick={() => {
            setShown((current) => !current);
          }}
        >
          {shown ? <EyeOffIcon aria-hidden="true" /> : <EyeIcon aria-hidden="true" />}
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Copy ${label}`}
          onClick={() => {
            void copyToClipboard(value).then((copied) => {
              if (copied) {
                notify.success(`${label} copied`, {
                  description: 'Clear your clipboard when done.',
                });
              } else notify.error('Copy failed');
            });
          }}
        >
          <CopyIcon aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

export function retrievalsLeft(remaining: number): string {
  if (remaining === 0) return 'No retrievals left.';
  return `${String(remaining)} ${remaining === 1 ? 'retrieval' : 'retrievals'} left.`;
}

/**
 * The reveal control of one value shared with the reader. Each reveal uses up
 * a retrieval on the server, so it only happens on an explicit click.
 */
export function SharedValueReveal({
  secretKey,
  remaining: initialRemaining,
  retrieve,
}: {
  secretKey: string;
  remaining: number;
  retrieve: () => Promise<SecretActionResult<RetrievedShare>>;
}) {
  const [share, setShare] = useEphemeralValue<RetrievedShare>();
  const [remaining, setRemaining] = useState(initialRemaining);
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function reveal() {
    setPending(true);
    setError(null);
    try {
      const result = await retrieve();
      if (result.ok) {
        setRemaining(result.data.remainingRetrievals);
        setOpened(true);
        setShare(result.data);
      } else {
        if (result.code === 'SHARE_NOT_AVAILABLE') setRemaining(0);
        setError(result.message);
      }
    } finally {
      setPending(false);
    }
  }

  if (share) {
    return (
      <div className="flex flex-col gap-2">
        <RevealedValue label={secretKey} value={share.value} />
        <p className="text-xs text-muted-foreground" role="status">
          {retrievalsLeft(remaining)} The value leaves this page after a minute, or as soon as you
          switch away.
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
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {opened && !error ? (
        <p role="status" className="text-xs text-muted-foreground">
          The value was cleared from this page.
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          size="sm"
          disabled={pending || remaining === 0}
          aria-busy={pending}
          aria-label={`Reveal ${secretKey}`}
          onClick={() => {
            void reveal();
          }}
        >
          {pending ? 'Revealing…' : 'Reveal'}
        </Button>
        <span className="text-xs text-muted-foreground">{retrievalsLeft(remaining)}</span>
      </div>
    </div>
  );
}
