'use client';

import {
  CREDENTIAL_CATEGORIES,
  type CredentialCategory,
  type LifecycleEntry,
  type LifecyclePolicyInput,
  type RotationProviderInfo,
} from '@envvault/shared';
import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import { ResponsiveModal } from '@/components/feedback/responsive-modal';
import { notify } from '@/components/feedback/toast';
import { FormField } from '@/components/forms/form-field';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SwitchField } from '@/components/ui/switch';
import { NativeSelect } from '@/components/ui/textarea';
import { personName } from '@/features/collaboration/format';
import { setLifecyclePolicyAction } from './actions';
import {
  buildProviderConfig,
  CATEGORY_LABELS,
  dateInputToIso,
  isoToDateInput,
  parseWarningDays,
} from './format';

export interface PersonChoice {
  id: string;
  email: string;
  displayName: string | null;
}

function wholeNumber(text: string): number | null | 'invalid' {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  return /^\d{1,5}$/.test(trimmed) ? Number(trimmed) : 'invalid';
}

/**
 * Creates or replaces the lifecycle policy of one credential. Everything here
 * is metadata about the credential. People notified and synchronisation
 * targets are not edited in this form and are sent back unchanged.
 */
export function PolicyDialog({
  workspaceId,
  entry,
  providers,
  people,
  onOpenChange,
}: {
  workspaceId: string;
  entry: LifecycleEntry;
  providers: readonly RotationProviderInfo[];
  people: readonly PersonChoice[];
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const formId = useId();
  const policy = entry.policy;
  const [category, setCategory] = useState<CredentialCategory>(policy?.category ?? 'OTHER');
  const [ownerUserId, setOwnerUserId] = useState(policy?.owner?.id ?? '');
  const [ownerTeam, setOwnerTeam] = useState(policy?.ownerTeam ?? '');
  const [expires, setExpires] = useState(isoToDateInput(policy?.expiresAt ?? null));
  const [interval, setIntervalDays] = useState(
    policy?.rotationIntervalDays ? String(policy.rotationIntervalDays) : '',
  );
  const [warning, setWarning] = useState(policy?.warningDays?.join(', ') ?? '');
  const [grace, setGrace] = useState(String(policy?.graceHours ?? 0));
  const [escalate, setEscalate] = useState(
    policy?.escalateAfterHours ? String(policy.escalateAfterHours) : '',
  );
  const [requireApproval, setRequireApproval] = useState(policy?.requireApproval ?? false);
  const [mode, setMode] = useState(policy?.mode ?? 'MANUAL');
  const [provider, setProvider] = useState(policy?.provider ?? '');
  const [settings, setSettings] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      Object.entries(policy?.providerConfig ?? {}).map(([key, value]) => [key, String(value)]),
    ),
  );
  const [autoRotate, setAutoRotate] = useState(policy?.autoRotate ?? false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | undefined>();
  const [pending, setPending] = useState(false);

  const chosen = providers.find((p) => p.key === provider);
  // A former owner who left the workspace stays selectable so saving does not silently drop them.
  const owners =
    policy?.owner && !people.some((p) => p.id === policy.owner?.id)
      ? [...people, policy.owner]
      : people;

  async function submit(event: React.SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    const found: Record<string, string> = {};
    const warningDays = parseWarningDays(warning);
    if (warningDays === 'invalid') {
      found.warningDays = 'Use whole days from 1 to 365, separated by commas.';
    }
    const rotationIntervalDays = wholeNumber(interval);
    if (rotationIntervalDays === 'invalid') found.rotationIntervalDays = 'Use a whole number.';
    const graceHours = wholeNumber(grace);
    if (graceHours === 'invalid') found.graceHours = 'Use a whole number.';
    const escalateAfterHours = wholeNumber(escalate);
    if (escalateAfterHours === 'invalid') found.escalateAfterHours = 'Use a whole number.';
    const expiresAt = expires === '' ? null : dateInputToIso(expires);
    if (expires !== '' && expiresAt === null) found.expiresAt = 'Choose a valid date.';
    if (mode === 'MANAGED' && !chosen?.available) found.provider = 'Choose a rotation provider.';
    if (
      Object.keys(found).length > 0 ||
      warningDays === 'invalid' ||
      rotationIntervalDays === 'invalid' ||
      graceHours === 'invalid' ||
      escalateAfterHours === 'invalid'
    ) {
      setErrors(found);
      return;
    }

    const managed = mode === 'MANAGED';
    const input: LifecyclePolicyInput = {
      category,
      ownerUserId: ownerUserId || null,
      ownerTeam: ownerTeam.trim() || null,
      expiresAt,
      rotationIntervalDays,
      warningDays,
      graceHours: graceHours ?? 0,
      requireApproval,
      autoRotate: managed && autoRotate,
      mode,
      provider: managed ? provider : null,
      providerConfig: managed && chosen ? buildProviderConfig(chosen.settings, settings) : {},
      notifyUserIds: policy?.notifyUsers.map((u) => u.id) ?? [],
      escalateAfterHours,
      syncMappingIds: policy?.syncMappingIds ?? [],
    };

    setPending(true);
    setErrors({});
    setFormError(undefined);
    try {
      const result = await setLifecyclePolicyAction(
        workspaceId,
        entry.project.id,
        entry.environment.id,
        entry.secret.id,
        input,
      );
      if (result.ok) {
        notify.success(result.message ?? 'Saved.');
        onOpenChange(false);
        router.refresh();
        return;
      }
      setErrors(result.fieldErrors ?? {});
      setFormError(result.message);
    } finally {
      setPending(false);
    }
  }

  return (
    <ResponsiveModal
      open
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
      title={policy ? 'Edit lifecycle policy' : 'Create lifecycle policy'}
      description={`What EnvVault should know about ${entry.secret.key}: who owns it, when it ends and how it is replaced. Never type the credential itself here.`}
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => {
              onOpenChange(false);
            }}
          >
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={pending} aria-busy={pending}>
            {pending ? 'Saving…' : 'Save policy'}
          </Button>
        </>
      }
    >
      <form id={formId} className="flex flex-col gap-4" noValidate onSubmit={(e) => void submit(e)}>
        {formError ? (
          <p role="alert" className="text-sm text-danger">
            {formError}
          </p>
        ) : null}
        <FormField label="Category" error={errors.category}>
          {(control) => (
            <NativeSelect
              {...control}
              value={category}
              onChange={(e) => {
                setCategory(e.target.value as CredentialCategory);
              }}
            >
              {CREDENTIAL_CATEGORIES.map((value) => (
                <option key={value} value={value}>
                  {CATEGORY_LABELS[value]}
                </option>
              ))}
            </NativeSelect>
          )}
        </FormField>
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField label="Owner" error={errors.ownerUserId}>
            {(control) => (
              <NativeSelect
                {...control}
                value={ownerUserId}
                onChange={(e) => {
                  setOwnerUserId(e.target.value);
                }}
              >
                <option value="">Nobody</option>
                {owners.map((person) => (
                  <option key={person.id} value={person.id}>
                    {personName(person)}
                  </option>
                ))}
              </NativeSelect>
            )}
          </FormField>
          <FormField label="Owning team" error={errors.ownerTeam}>
            {(control) => (
              <Input
                {...control}
                value={ownerTeam}
                maxLength={100}
                onChange={(e) => {
                  setOwnerTeam(e.target.value);
                }}
              />
            )}
          </FormField>
        </div>
        <FormField
          label="Expiry date"
          error={errors.expiresAt}
          description="The date the issuer states, in UTC. Leave empty when it is not known: EnvVault then shows the expiry as unknown and does not guess."
        >
          {(control) => (
            <Input
              {...control}
              type="date"
              value={expires}
              onChange={(e) => {
                setExpires(e.target.value);
              }}
            />
          )}
        </FormField>
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField
            label="Rotation interval in days"
            error={errors.rotationIntervalDays}
            description="Empty inherits the environment's interval, if it has one."
          >
            {(control) => (
              <Input
                {...control}
                inputMode="numeric"
                value={interval}
                onChange={(e) => {
                  setIntervalDays(e.target.value);
                }}
              />
            )}
          </FormField>
          <FormField
            label="Warning days before expiry"
            error={errors.warningDays}
            description="For example 30, 14, 7, 1. Empty inherits from the environment, then the built in defaults."
          >
            {(control) => (
              <Input
                {...control}
                value={warning}
                onChange={(e) => {
                  setWarning(e.target.value);
                }}
              />
            )}
          </FormField>
          <FormField
            label="Grace period in hours"
            error={errors.graceHours}
            description="How long the previous credential stays valid after the new one is stored."
          >
            {(control) => (
              <Input
                {...control}
                inputMode="numeric"
                value={grace}
                onChange={(e) => {
                  setGrace(e.target.value);
                }}
              />
            )}
          </FormField>
          <FormField
            label="Escalate unhandled alerts after hours"
            error={errors.escalateAfterHours}
            description="Empty uses the default."
          >
            {(control) => (
              <Input
                {...control}
                inputMode="numeric"
                value={escalate}
                onChange={(e) => {
                  setEscalate(e.target.value);
                }}
              />
            )}
          </FormField>
        </div>
        <SwitchField
          checked={requireApproval}
          onCheckedChange={setRequireApproval}
          label="Require approval before every rotation"
          description="A reviewer has to approve each rotation of this credential, whatever the environment asks for."
        />
        <FormField
          label="Rotation mode"
          error={errors.mode}
          description={
            mode === 'MANUAL'
              ? 'A person supplies the replacement value when rotating.'
              : 'A provider creates the replacement. Nobody types or sees it.'
          }
        >
          {(control) => (
            <NativeSelect
              {...control}
              value={mode}
              onChange={(e) => {
                setMode(e.target.value === 'MANAGED' ? 'MANAGED' : 'MANUAL');
              }}
            >
              <option value="MANUAL">Manual</option>
              <option value="MANAGED">Managed by a provider</option>
            </NativeSelect>
          )}
        </FormField>
        {mode === 'MANAGED' ? (
          <>
            <FormField
              label="Rotation provider"
              required
              error={errors.provider}
              description={chosen?.description}
            >
              {(control) => (
                <NativeSelect
                  {...control}
                  value={provider}
                  onChange={(e) => {
                    setProvider(e.target.value);
                    setSettings({});
                  }}
                >
                  <option value="">Choose a provider</option>
                  {providers.map((p) => (
                    <option key={p.key} value={p.key} disabled={!p.available}>
                      {p.available ? p.name : `${p.name} (unavailable)`}
                    </option>
                  ))}
                </NativeSelect>
              )}
            </FormField>
            {providers.some((p) => !p.available) ? (
              <ul aria-label="Unavailable providers" className="text-sm text-muted-foreground">
                {providers
                  .filter((p) => !p.available)
                  .map((p) => (
                    <li key={p.key}>
                      {p.name}: {p.unavailableReason ?? 'not available on this server'}
                    </li>
                  ))}
              </ul>
            ) : null}
            {chosen && chosen.settings.length > 0 ? (
              <fieldset className="flex flex-col gap-3 rounded-md border p-3">
                <legend className="px-1 text-sm font-medium">Provider settings</legend>
                {errors.providerConfig ? (
                  <p role="alert" className="text-sm text-danger">
                    {errors.providerConfig}
                  </p>
                ) : null}
                <div className="grid gap-3 sm:grid-cols-2">
                  {chosen.settings.map((setting) => (
                    <FormField key={setting.key} label={setting.label} required={setting.required}>
                      {(control) =>
                        setting.type === 'choice' || setting.type === 'boolean' ? (
                          <NativeSelect
                            {...control}
                            value={settings[setting.key] ?? ''}
                            onChange={(e) => {
                              setSettings((s) => ({ ...s, [setting.key]: e.target.value }));
                            }}
                          >
                            <option value="">Default</option>
                            {setting.type === 'boolean' ? (
                              <>
                                <option value="true">Yes</option>
                                <option value="false">No</option>
                              </>
                            ) : (
                              setting.choices.map((choice) => (
                                <option key={choice} value={choice}>
                                  {choice}
                                </option>
                              ))
                            )}
                          </NativeSelect>
                        ) : (
                          <Input
                            {...control}
                            {...(setting.type === 'number'
                              ? { inputMode: 'numeric' as const }
                              : {})}
                            maxLength={200}
                            value={settings[setting.key] ?? ''}
                            onChange={(e) => {
                              setSettings((s) => ({ ...s, [setting.key]: e.target.value }));
                            }}
                          />
                        )
                      }
                    </FormField>
                  ))}
                </div>
              </fieldset>
            ) : null}
            <SwitchField
              checked={autoRotate}
              onCheckedChange={setAutoRotate}
              label="Rotate automatically"
              description="Off unless switched on here. Needs a rotation interval or an expiry date."
            />
            {errors.autoRotate ? (
              <p role="alert" className="text-sm text-danger">
                {errors.autoRotate}
              </p>
            ) : null}
          </>
        ) : null}
      </form>
    </ResponsiveModal>
  );
}
