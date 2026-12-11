'use client';

import { CopyIcon, EyeIcon, EyeOffIcon, LoaderIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { notify } from '@/components/feedback/toast';
import { copyToClipboard } from '@/components/forms/clipboard';
import { SECRET_MASK } from '@/components/forms/secret-masked-field';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { revealSecretAction } from './actions';
import { StepUpDialog } from './step-up-dialog';

/** How long a revealed value stays visible. */
export const REVEAL_DURATION_MS = 30_000;

export interface SecretValueCellProps {
  workspaceId: string;
  projectId: string;
  environmentId: string;
  secretId: string;
  secretKey: string;
  hasValue: boolean;
  /** The caller holds `secret:read` here. The API decides; this only hides the control. */
  canReveal: boolean;
  multiline: boolean;
}

type Intent = 'reveal' | 'copy';

/**
 * Masked value with reveal, auto hide and copy. The plaintext lives only in
 * this component's state while shown: it is cleared when the user hides it,
 * after {@link REVEAL_DURATION_MS}, when the tab is hidden, and when the row
 * unmounts (another page, filter or environment). It is never written to
 * storage, the URL or a cache.
 *
 * Copying a hidden value fetches it through the same audited reveal, with the
 * same password confirmation, and puts it on the clipboard without showing it.
 */
export function SecretValueCell({
  workspaceId,
  projectId,
  environmentId,
  secretId,
  secretKey,
  hasValue,
  canReveal,
  multiline,
}: SecretValueCellProps) {
  const [value, setValue] = useState<string | null>(null);
  const [loading, setLoading] = useState<Intent | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(0);
  // What the password confirmation was asked for, so it resumes the same action.
  const stepUpFor = useRef<Intent>('reveal');
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const revealed = value !== null;

  useEffect(() => {
    if (!revealed) return;
    const hideAt = Date.now() + REVEAL_DURATION_MS;
    const timer = setTimeout(() => {
      setValue(null);
    }, REVEAL_DURATION_MS);
    const countdown = setInterval(() => {
      setSecondsLeft(Math.max(0, Math.ceil((hideAt - Date.now()) / 1000)));
    }, 1000);
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') setValue(null);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearTimeout(timer);
      clearInterval(countdown);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [revealed]);

  async function toClipboard(text: string) {
    if (await copyToClipboard(text)) {
      notify.success(`${secretKey} copied`, {
        description:
          'The clipboard is outside EnvVault: other apps and clipboard history may keep it. Clear it when you are done.',
      });
    } else {
      notify.error('Copy failed');
    }
  }

  async function fetchValue(intent: Intent) {
    setLoading(intent);
    try {
      const result = await revealSecretAction(workspaceId, projectId, environmentId, secretId);
      if (result.ok) {
        if (intent === 'copy') {
          await toClipboard(result.data.value);
        } else {
          setSecondsLeft(REVEAL_DURATION_MS / 1000);
          setValue(result.data.value);
        }
      } else if (result.code === 'STEP_UP_REQUIRED') {
        stepUpFor.current = intent;
        setStepUpOpen(true);
      } else {
        notify.error(result.message);
      }
    } finally {
      setLoading(null);
    }
  }

  if (!hasValue) {
    return <span className="text-sm text-muted-foreground italic">Not set</span>;
  }

  const spinner = (
    <LoaderIcon aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
  );
  let icon = <EyeIcon aria-hidden="true" />;
  if (loading === 'reveal') icon = spinner;
  else if (revealed) icon = <EyeOffIcon aria-hidden="true" />;

  return (
    <div className="flex min-w-0 items-center gap-1">
      <span className="min-w-0 flex-1 font-mono text-sm">
        {revealed ? (
          <code
            data-testid="secret-value"
            className={cn(
              'block max-h-40 overflow-auto rounded-sm bg-surface-muted px-1.5 py-0.5 break-all text-foreground',
              multiline ? 'whitespace-pre-wrap' : 'whitespace-pre',
            )}
          >
            {value === '' ? <span className="text-muted-foreground italic">(empty)</span> : value}
          </code>
        ) : (
          <span aria-label="Value hidden" className="text-muted-foreground">
            {SECRET_MASK}
          </span>
        )}
      </span>
      {canReveal ? (
        <>
          {revealed ? (
            // Seconds ticking in a live region would be read out thirty times.
            <span
              aria-hidden="true"
              data-testid="reveal-countdown"
              className="shrink-0 text-2xs text-muted-foreground tabular-nums"
              title="The value hides itself"
            >
              {secondsLeft} s
            </span>
          ) : null}
          <Button
            variant="ghost"
            size="icon-sm"
            disabled={loading !== null}
            aria-pressed={revealed}
            aria-label={revealed ? `Hide ${secretKey}` : `Reveal ${secretKey}`}
            title={revealed ? 'Hide' : 'Reveal for 30 seconds'}
            onClick={() => {
              if (revealed) setValue(null);
              else void fetchValue('reveal');
            }}
          >
            {icon}
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            disabled={loading !== null}
            aria-label={`Copy ${secretKey}`}
            title={revealed ? 'Copy' : 'Copy without showing'}
            onClick={() => {
              if (value === null) void fetchValue('copy');
              else void toClipboard(value);
            }}
          >
            {loading === 'copy' ? spinner : <CopyIcon aria-hidden="true" />}
          </Button>
          <span className="sr-only" role="status">
            {revealed ? `${secretKey} is shown and hides itself after 30 seconds` : ''}
          </span>
        </>
      ) : null}
      <StepUpDialog
        open={stepUpOpen}
        onOpenChange={setStepUpOpen}
        onConfirmed={() => {
          void fetchValue(stepUpFor.current);
        }}
      />
    </div>
  );
}
