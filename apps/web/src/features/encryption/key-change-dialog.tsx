'use client';

import type { KeyProviderCheck } from '@envvault/shared';
import { CopyIcon } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ResponsiveModal } from '@/components/feedback/responsive-modal';
import { StatusBadge } from '@/components/feedback/status-badge';
import { notify } from '@/components/feedback/toast';
import { copyToClipboard } from '@/components/forms/clipboard';
import { FormField } from '@/components/forms/form-field';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect, Textarea } from '@/components/ui/textarea';
import { StepUpDialog } from '@/features/secrets/step-up-dialog';
import { checkKeyProviderAction, proposeKeyChangeAction } from './actions';
import { EMPTY_TRANSIT_FORM, type TransitForm, transitSettings, transitSetup } from './format';

const STEPS = ['Prepare the key', 'Connect', 'Propose'] as const;
const STEP_UP_TEXT = 'Changing the key that protects a workspace needs your password.';

function CopyBlock({ label, text }: { label: string; text: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">{label}</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            void copyToClipboard(text).then((copied) => {
              if (copied) notify.success(`${label} copied`);
              else notify.error('Copy failed', { description: 'Select the text and copy it.' });
            });
          }}
        >
          <CopyIcon aria-hidden="true" />
          Copy<span className="sr-only">: {label}</span>
        </Button>
      </div>
      <pre
        // A long path scrolls inside the block and never widens the dialog.
        tabIndex={0}
        aria-label={label}
        className="focus-ring overflow-x-auto rounded-md border bg-surface-muted p-3 font-mono text-xs"
      >
        {text}
      </pre>
    </div>
  );
}

export interface KeyChangeDialogProps {
  workspaceId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Three steps to move a workspace onto the customer's own Transit key: the
 * commands to run on their side, the connection with a check that saves
 * nothing, and the proposal. The credential lives in this component's state
 * only and is dropped when the dialog closes, whatever the outcome.
 */
export function KeyChangeDialog({ workspaceId, open, onOpenChange }: KeyChangeDialogProps) {
  const router = useRouter();
  const [step, setStep] = useState(0);
  const [form, setForm] = useState<TransitForm>(EMPTY_TRANSIT_FORM);
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [check, setCheck] = useState<KeyProviderCheck | null>(null);
  const [pending, setPending] = useState<'check' | 'propose' | null>(null);
  const [stepUp, setStepUp] = useState<'check' | 'propose' | null>(null);

  const setup = transitSetup(form.mount, form.keyName);
  const set = <K extends keyof TransitForm>(key: K, value: TransitForm[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
    // A result describes the settings it was run with.
    setCheck(null);
  };

  function close(next: boolean) {
    if (pending) return;
    if (!next) {
      setForm(EMPTY_TRANSIT_FORM);
      setReason('');
      setErrors({});
      setCheck(null);
      setStep(0);
    }
    onOpenChange(next);
  }

  async function runCheck() {
    setPending('check');
    setErrors({});
    try {
      const result = await checkKeyProviderAction(workspaceId, transitSettings(form));
      if (result.ok) setCheck(result.data);
      else if (result.code === 'STEP_UP_REQUIRED') setStepUp('check');
      else {
        setErrors(result.fieldErrors ?? {});
        setCheck({ ok: false, reason: 'SETTINGS', message: result.message });
      }
    } finally {
      setPending(null);
    }
  }

  async function propose() {
    setPending('propose');
    setErrors({});
    try {
      const result = await proposeKeyChangeAction(workspaceId, {
        provider: 'VAULT_TRANSIT',
        settings: transitSettings(form),
        reason,
      });
      if (result.ok) {
        notify.success(result.message ?? 'Key change proposed.');
        setPending(null);
        close(false);
        router.refresh();
      } else if (result.code === 'STEP_UP_REQUIRED') {
        setStepUp('propose');
      } else {
        setErrors(result.fieldErrors ?? {});
        notify.error(result.message);
        // A problem with a connection field is fixed on the step that holds it.
        if (result.fieldErrors && !('reason' in result.fieldErrors)) setStep(1);
      }
    } finally {
      setPending(null);
    }
  }

  const stepTitle = STEPS[step] ?? STEPS[0];
  return (
    <>
      <ResponsiveModal
        open={open}
        onOpenChange={close}
        title="Use your own key"
        description="EnvVault asks your Vault or OpenBao to wrap and unwrap this workspace's key. The key itself never leaves your server."
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (step < 2) setStep(step + 1);
            else void propose();
          }}
        >
          <p className="text-xs text-muted-foreground" aria-live="polite">
            Step {step + 1} of {STEPS.length}: <span className="font-medium">{stepTitle}</span>
          </p>

          {step === 0 ? (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <FormField label="Transit mount" error={errors.mount} required>
                  {(control) => (
                    <Input
                      {...control}
                      value={form.mount}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => {
                        set('mount', event.target.value);
                      }}
                    />
                  )}
                </FormField>
                <FormField label="Key name" error={errors.keyName} required>
                  {(control) => (
                    <Input
                      {...control}
                      value={form.keyName}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => {
                        set('keyName', event.target.value);
                      }}
                    />
                  )}
                </FormField>
              </div>
              {setup ? (
                <>
                  <CopyBlock label="Create the key" text={setup.key} />
                  <CopyBlock label="Policy for EnvVault" text={setup.policy} />
                  <p className="text-sm text-muted-foreground">
                    Run the first on your server, then attach the policy to the AppRole or token
                    EnvVault will use. It allows encrypt and decrypt on this one key. It cannot
                    read, export, rotate or delete it.
                  </p>
                </>
              ) : (
                <p className="text-sm text-muted-foreground">
                  Enter the mount and a key name to see the command and the policy to copy.
                </p>
              )}
            </>
          ) : null}

          {step === 1 ? (
            <>
              <FormField
                label="Address"
                description="https only. The address alone, such as https://vault.example.com:8200."
                error={errors.address}
                required
              >
                {(control) => (
                  <Input
                    {...control}
                    type="url"
                    inputMode="url"
                    value={form.address}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => {
                      set('address', event.target.value);
                    }}
                  />
                )}
              </FormField>
              <FormField label="Namespace" description="Optional." error={errors.namespace}>
                {(control) => (
                  <Input
                    {...control}
                    value={form.namespace}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => {
                      set('namespace', event.target.value);
                    }}
                  />
                )}
              </FormField>
              <FormField
                label="CA certificate"
                description="Optional. One certificate in PEM form, if your server uses a private authority. It is trusted for this workspace's connection only."
                error={errors.caCertificate}
              >
                {(control) => (
                  <Textarea
                    {...control}
                    rows={3}
                    className="font-mono text-xs"
                    value={form.caCertificate}
                    spellCheck={false}
                    onChange={(event) => {
                      set('caCertificate', event.target.value);
                    }}
                  />
                )}
              </FormField>
              <FormField label="Sign in with">
                {(control) => (
                  <NativeSelect
                    {...control}
                    value={form.method}
                    onChange={(event) => {
                      set('method', event.target.value === 'token' ? 'token' : 'approle');
                    }}
                  >
                    <option value="approle">AppRole</option>
                    <option value="token">Token</option>
                  </NativeSelect>
                )}
              </FormField>
              {form.method === 'approle' ? (
                <>
                  <FormField label="AppRole mount" error={errors.approleMount} required>
                    {(control) => (
                      <Input
                        {...control}
                        value={form.approleMount}
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(event) => {
                          set('approleMount', event.target.value);
                        }}
                      />
                    )}
                  </FormField>
                  <FormField label="Role ID" error={errors.roleId} required>
                    {(control) => (
                      <Input
                        {...control}
                        type="password"
                        value={form.roleId}
                        autoComplete="off"
                        onChange={(event) => {
                          set('roleId', event.target.value);
                        }}
                      />
                    )}
                  </FormField>
                  <FormField label="Secret ID" error={errors.secretId} required>
                    {(control) => (
                      <Input
                        {...control}
                        type="password"
                        value={form.secretId}
                        autoComplete="off"
                        onChange={(event) => {
                          set('secretId', event.target.value);
                        }}
                      />
                    )}
                  </FormField>
                </>
              ) : (
                <FormField label="Token" error={errors.token} required>
                  {(control) => (
                    <Input
                      {...control}
                      type="password"
                      value={form.token}
                      autoComplete="off"
                      onChange={(event) => {
                        set('token', event.target.value);
                      }}
                    />
                  )}
                </FormField>
              )}
              <p className="text-sm text-muted-foreground">
                The credential is stored encrypted and is never shown again, here or anywhere else.
              </p>
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  type="button"
                  variant="outline"
                  disabled={pending !== null}
                  aria-busy={pending === 'check'}
                  onClick={() => {
                    void runCheck();
                  }}
                >
                  {pending === 'check' ? 'Checking…' : 'Check connection'}
                </Button>
                <span role="status" className="flex min-w-0 items-center gap-2 text-sm">
                  {check ? (
                    <>
                      <StatusBadge
                        tone={check.ok ? 'success' : 'danger'}
                        label={check.ok ? 'Works' : 'Failed'}
                      />
                      <span className="text-muted-foreground">{check.message}</span>
                    </>
                  ) : null}
                </span>
              </div>
            </>
          ) : null}

          {step === 2 ? (
            <>
              <FormField
                label="Reason"
                description="Shown to whoever reviews the change and kept in the audit log."
                error={errors.reason}
                required
              >
                {(control) => (
                  <Textarea
                    {...control}
                    rows={3}
                    maxLength={500}
                    value={reason}
                    onChange={(event) => {
                      setReason(event.target.value);
                    }}
                  />
                )}
              </FormField>
              <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
                <li>
                  Another person with the permission must approve. If nobody else holds it, the
                  change waits out a delay and can be cancelled meanwhile.
                </li>
                <li>
                  Stored values are not encrypted again. Only the workspace key is wrapped under
                  your key, and the old wrapping is kept for 7 days.
                </li>
                <li>
                  From then on, if your server is down, sealed or refuses EnvVault, values in this
                  workspace cannot be read until it answers.
                </li>
              </ul>
            </>
          ) : null}

          <div className="flex justify-between gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={pending !== null}
              onClick={() => {
                if (step === 0) close(false);
                else setStep(step - 1);
              }}
            >
              {step === 0 ? 'Cancel' : 'Back'}
            </Button>
            {step < 2 ? (
              <Button type="submit" disabled={step === 0 && !setup}>
                Next
              </Button>
            ) : (
              <Button
                type="submit"
                disabled={pending !== null || reason.trim() === ''}
                aria-busy={pending === 'propose'}
              >
                {pending === 'propose' ? 'Proposing…' : 'Propose change'}
              </Button>
            )}
          </div>
        </form>
      </ResponsiveModal>
      <StepUpDialog
        open={stepUp !== null}
        onOpenChange={(next) => {
          if (!next) setStepUp(null);
        }}
        description={STEP_UP_TEXT}
        onConfirmed={() => {
          const resume = stepUp;
          setStepUp(null);
          if (resume === 'check') void runCheck();
          else if (resume === 'propose') void propose();
        }}
      />
    </>
  );
}
