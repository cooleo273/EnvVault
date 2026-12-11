'use client';

import type {
  AutomationRule,
  AutomationTrigger,
  IntegrationConnectionSummary,
} from '@envvault/shared';
import { AUTOMATION_LIMITS } from '@envvault/shared';
import { Plus } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ConfirmDialog } from '@/components/feedback/confirm-dialog';
import { EmptyState } from '@/components/feedback/states';
import { StatusBadge } from '@/components/feedback/status-badge';
import { notify } from '@/components/feedback/toast';
import { ResponsiveModal } from '@/components/feedback/responsive-modal';
import { FormField } from '@/components/forms/form-field';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/textarea';
import { useStepUp } from '@/features/machines/shared';
import {
  createRuleAction,
  deleteRuleAction,
  requestPolicyAction,
  runRuleAction,
  updateRuleAction,
} from './automation-actions';
import { utc } from './status';

const TRIGGERS: { value: AutomationTrigger; label: string; detail: string }[] = [
  { value: 'MANUAL', label: 'Manual', detail: 'A saved sync, run only when someone asks.' },
  { value: 'SCHEDULE', label: 'Schedule', detail: 'Syncs on an interval.' },
  {
    value: 'SECRET_UPDATE',
    label: 'Secret update',
    detail: 'Syncs when new secret versions are waiting, checked every few minutes.',
  },
  {
    value: 'RECONCILIATION',
    label: 'Drift check',
    detail: 'Reports differences on an interval. Never writes.',
  },
  {
    value: 'HEALTH_CHECK',
    label: 'Connection check',
    detail: 'Checks the token on an interval, to notice recovery sooner.',
  },
];
const SCHEDULED: AutomationTrigger[] = ['SCHEDULE', 'RECONCILIATION', 'HEALTH_CHECK'];
const label = (t: AutomationTrigger) => TRIGGERS.find((x) => x.value === t)?.label ?? t;

export function AutomationRules({
  workspaceId,
  projectId,
  rules,
  connections,
  canManage,
}: {
  workspaceId: string;
  projectId: string;
  rules: AutomationRule[];
  connections: IntegrationConnectionSummary[];
  canManage: boolean;
}) {
  const router = useRouter();
  const { run, dialog } = useStepUp();
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<AutomationRule | null>(null);
  const done = (_: unknown, message?: string) => {
    if (message) notify.success(message);
    router.refresh();
  };
  return (
    <section aria-labelledby="rules-heading" className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex flex-col gap-1">
          <h2 id="rules-heading" className="text-base font-semibold">
            Automation rules
          </h2>
          <p className="max-w-2xl text-sm text-muted-foreground">
            Manual sync stays the default: a rule does nothing until it is turned on. Each run acts
            with its creator&apos;s access at that moment, never overwrites a conflict, and needs
            approval on protected or Production targets unless a reviewer approved a policy for this
            exact rule. Editing a rule clears its policy. Times are in UTC.
          </p>
        </div>
        {canManage && connections.length > 0 ? (
          <Button
            onClick={() => {
              setCreating(true);
            }}
          >
            <Plus aria-hidden="true" /> New rule
          </Button>
        ) : null}
      </div>
      {rules.length === 0 ? (
        <EmptyState
          title="No automation rules"
          description={
            connections.length === 0
              ? 'Connect an integration first.'
              : 'Synchronisation stays manual until you add a rule.'
          }
        />
      ) : (
        <ul className="flex flex-col gap-3" aria-label="Rules">
          {rules.map((rule) => (
            <li key={rule.id} className="flex flex-col gap-2 rounded-md border p-3">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium">{rule.name}</span>
                  <StatusBadge
                    tone={rule.pausedAt ? 'warning' : rule.enabled ? 'success' : 'neutral'}
                    label={rule.pausedAt ? 'Paused' : rule.enabled ? 'On' : 'Off'}
                  />
                  {rule.policy.required ? (
                    <StatusBadge
                      tone={rule.policy.active ? 'success' : 'warning'}
                      label={rule.policy.active ? 'Policy approved' : 'Approval each run'}
                    />
                  ) : null}
                </span>
                {canManage ? (
                  <span className="flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        const toggle = () =>
                          run(
                            () =>
                              updateRuleAction(workspaceId, projectId, rule.id, {
                                enabled: !rule.enabled || rule.pausedAt !== null,
                              }),
                            done,
                          );
                        void toggle();
                      }}
                    >
                      {rule.enabled && !rule.pausedAt ? 'Turn off' : 'Turn on'}
                    </Button>
                    {rule.mappingId &&
                    ['MANUAL', 'SCHEDULE', 'SECRET_UPDATE'].includes(rule.trigger) ? (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          void run(() => runRuleAction(workspaceId, projectId, rule.id), done);
                        }}
                      >
                        Run now
                      </Button>
                    ) : null}
                    {rule.policy.required && !rule.policy.active ? (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          void run(
                            () => requestPolicyAction(workspaceId, projectId, rule.id),
                            done,
                          );
                        }}
                      >
                        Request policy
                      </Button>
                    ) : null}
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setRemoving(rule);
                      }}
                    >
                      Delete
                    </Button>
                  </span>
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">
                {label(rule.trigger)}
                {rule.intervalMinutes ? ` every ${String(rule.intervalMinutes)} minutes` : ''}
                {rule.source ? ` · ${rule.source.name} to ${rule.target ?? ''}` : ''}
                {` · last evaluated ${utc(rule.lastEvaluatedAt)}`}
                {rule.nextEvaluationAt ? ` · next ${utc(rule.nextEvaluationAt)}` : ''}
                {rule.pausedReason ? ` · paused after ${rule.pausedReason}` : ''}
              </p>
            </li>
          ))}
        </ul>
      )}
      {creating ? (
        <RuleForm
          workspaceId={workspaceId}
          projectId={projectId}
          connections={connections}
          run={run}
          onClose={() => {
            setCreating(false);
            router.refresh();
          }}
        />
      ) : null}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        title="Delete this rule?"
        description="Jobs it already started keep their history. Queued ones still run."
        confirmLabel="Delete rule"
        destructive
        onConfirm={() => {
          const rule = removing;
          setRemoving(null);
          if (rule) void run(() => deleteRuleAction(workspaceId, projectId, rule.id), done);
        }}
      />
      {dialog}
    </section>
  );
}

function RuleForm({
  workspaceId,
  projectId,
  connections,
  run,
  onClose,
}: {
  workspaceId: string;
  projectId: string;
  connections: IntegrationConnectionSummary[];
  run: ReturnType<typeof useStepUp>['run'];
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [trigger, setTrigger] = useState<AutomationTrigger>('MANUAL');
  const [connectionId, setConnectionId] = useState(connections[0]?.id ?? '');
  const mappings = connections.find((c) => c.id === connectionId)?.mappings ?? [];
  const [mappingId, setMappingId] = useState(mappings[0]?.id ?? '');
  const [minutes, setMinutes] = useState('60');
  const [policy, setPolicy] = useState<'PAUSE_RULE' | 'KEEP_ENABLED'>('PAUSE_RULE');
  const scheduled = SCHEDULED.includes(trigger);

  function submit() {
    const send = () =>
      run(
        () =>
          createRuleAction(workspaceId, projectId, {
            name,
            integrationId: connectionId,
            trigger,
            failurePolicy: policy,
            ...(trigger === 'HEALTH_CHECK' ? {} : { mappingId }),
            ...(scheduled ? { intervalMinutes: Number(minutes) } : {}),
          }),
        (_, message) => {
          if (message) notify.success(message);
          onClose();
        },
      );
    void send();
  }

  return (
    <ResponsiveModal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="New automation rule"
      description="Rules are created off. Turn one on when you are ready."
    >
      <form
        className="flex flex-col gap-3"
        aria-label="New automation rule"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <FormField label="Name" required>
          {(control) => (
            <Input
              {...control}
              value={name}
              maxLength={100}
              onChange={(e) => {
                setName(e.target.value);
              }}
            />
          )}
        </FormField>
        <FormField label="Trigger" description={TRIGGERS.find((t) => t.value === trigger)?.detail}>
          {(control) => (
            <NativeSelect
              {...control}
              value={trigger}
              onChange={(e) => {
                setTrigger(e.target.value as AutomationTrigger);
              }}
            >
              {TRIGGERS.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </NativeSelect>
          )}
        </FormField>
        <FormField label="Integration">
          {(control) => (
            <NativeSelect
              {...control}
              value={connectionId}
              onChange={(e) => {
                setConnectionId(e.target.value);
                setMappingId(
                  connections.find((c) => c.id === e.target.value)?.mappings[0]?.id ?? '',
                );
              }}
            >
              {connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </NativeSelect>
          )}
        </FormField>
        {trigger !== 'HEALTH_CHECK' ? (
          <FormField label="Source and target">
            {(control) => (
              <NativeSelect
                {...control}
                value={mappingId}
                onChange={(e) => {
                  setMappingId(e.target.value);
                }}
              >
                {mappings.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.environment.name} to {m.target}
                  </option>
                ))}
              </NativeSelect>
            )}
          </FormField>
        ) : null}
        {scheduled ? (
          <FormField
            label="Interval in minutes"
            description={`At least ${String(AUTOMATION_LIMITS.minIntervalMinutes)}.`}
          >
            {(control) => (
              <Input
                {...control}
                type="number"
                min={AUTOMATION_LIMITS.minIntervalMinutes}
                max={AUTOMATION_LIMITS.maxIntervalMinutes}
                value={minutes}
                onChange={(e) => {
                  setMinutes(e.target.value);
                }}
              />
            )}
          </FormField>
        ) : null}
        <FormField label="After three failures in a row">
          {(control) => (
            <NativeSelect
              {...control}
              value={policy}
              onChange={(e) => {
                setPolicy(e.target.value as 'PAUSE_RULE' | 'KEEP_ENABLED');
              }}
            >
              <option value="PAUSE_RULE">Pause the rule</option>
              <option value="KEEP_ENABLED">Keep running</option>
            </NativeSelect>
          )}
        </FormField>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={!name.trim() || (trigger !== 'HEALTH_CHECK' && !mappingId)}
          >
            Create rule
          </Button>
        </div>
      </form>
    </ResponsiveModal>
  );
}
