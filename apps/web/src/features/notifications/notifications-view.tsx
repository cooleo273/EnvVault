'use client';

import type {
  NotificationCategory,
  NotificationList,
  NotificationPreference,
} from '@envvault/shared';
import { BellOff, CheckCheck } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { EmptyState } from '@/components/feedback/states';
import { notify } from '@/components/feedback/toast';
import { Button } from '@/components/ui/button';
import { SwitchField } from '@/components/ui/switch';
import { utc } from '@/features/integrations/status';
import { cn } from '@/lib/utils';
import { markAllReadAction, markReadAction, savePreferencesAction } from './actions';

const CATEGORIES: Record<NotificationCategory, string> = {
  integration_failures: 'Failed synchronisations',
  integration_approvals: 'Approval requests and decisions',
  integration_health: 'Connection problems and drift',
  change_requests: 'Change requests: reviews, decisions, comments and mentions',
  temporary_access: 'Temporary access: granted, expiring, revoked and expired',
  secret_sharing: 'Secret sharing: values shared with you and retrievals of your shares',
  credential_lifecycle:
    'Credential lifecycle: expiry warnings, rotation approvals, results and failures',
  security_alerts: 'Security alerts: new, escalated and assigned to you',
};

/** A path inside this app. Anything else is shown as text, so a stored link can never lead off site. */
function isInternalPath(link: string | null): link is string {
  return link !== null && /^\/(?![/\\])/.test(link);
}

export function NotificationsView({
  list,
  preferences,
}: {
  list: NotificationList;
  preferences: NotificationPreference[];
}) {
  const router = useRouter();
  const [prefs, setPrefs] = useState(preferences);

  async function read(id: string) {
    const result = await markReadAction(id);
    if (!result.ok) notify.error(result.message);
    router.refresh();
  }

  async function toggle(category: NotificationCategory, inApp: boolean) {
    const result = await savePreferencesAction({ items: [{ category, inApp }] });
    if (result.ok) setPrefs(result.data.items);
    else notify.error(result.message);
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-10">
      <section aria-labelledby="notifications-heading" className="flex flex-col gap-4">
        <div className="flex items-end justify-between gap-3 border-b pb-5">
          <div className="flex flex-col gap-1">
            <h1 id="notifications-heading" className="text-2xl font-semibold tracking-tight">
              Notifications
            </h1>
            <p className="text-sm text-muted-foreground">
              {list.unread > 0 ? `${String(list.unread)} unread` : 'You have read everything.'}
            </p>
          </div>
          {list.unread > 0 ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void markAllReadAction().then(() => {
                  router.refresh();
                });
              }}
            >
              <CheckCheck aria-hidden="true" />
              Mark all read
            </Button>
          ) : null}
        </div>
        {list.items.length === 0 ? (
          <div className="card-lit rounded-lg border bg-surface">
            <EmptyState
              icon={BellOff}
              title="Nothing yet"
              description="Reviews, access changes, shares, rotations, alerts and integration events will appear here."
            />
          </div>
        ) : (
          <ul
            className="card-lit divide-y overflow-hidden rounded-lg border bg-surface"
            aria-label="Notifications"
          >
            {list.items.map((n) => (
              <li
                key={n.id}
                className={cn(
                  'relative flex gap-3 px-4 py-3 text-sm transition-colors',
                  n.readAt ? 'bg-surface-muted/60' : 'hover:bg-accent/40',
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'mt-1.5 size-2 shrink-0 rounded-full',
                    n.readAt ? 'bg-border-strong' : 'bg-brand',
                  )}
                />
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className={n.readAt ? 'text-muted-foreground' : 'font-medium'}>
                    {n.readAt ? null : <span className="sr-only">Unread: </span>}
                    {isInternalPath(n.link) ? (
                      <Link
                        className="focus-ring rounded-sm underline decoration-border-strong underline-offset-4 hover:decoration-brand"
                        href={n.link}
                        onClick={() => {
                          void read(n.id);
                        }}
                      >
                        {n.title}
                      </Link>
                    ) : (
                      n.title
                    )}
                  </span>
                  {n.body ? <span className="text-sm text-muted-foreground">{n.body}</span> : null}
                  <span className="font-mono text-xs text-muted-foreground">
                    {utc(n.createdAt)}
                  </span>
                </span>
                {n.readAt ? null : (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="shrink-0"
                    onClick={() => {
                      void read(n.id);
                    }}
                  >
                    Mark read
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-labelledby="preferences-heading" className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h2 id="preferences-heading" className="text-base font-semibold">
            Preferences
          </h2>
          <p className="text-sm text-muted-foreground">
            These control in app notifications. Email is not available yet.
          </p>
        </div>
        <ul className="card-lit divide-y rounded-lg border bg-surface">
          {prefs.map((p) => {
            const [name = '', detail] = CATEGORIES[p.category].split(': ');
            return (
              <li key={p.category} className="px-4 py-3">
                <SwitchField
                  checked={p.inApp}
                  onCheckedChange={(checked) => {
                    void toggle(p.category, checked);
                  }}
                  label={name}
                  {...(detail
                    ? { description: `${detail.charAt(0).toUpperCase()}${detail.slice(1)}` }
                    : {})}
                />
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
