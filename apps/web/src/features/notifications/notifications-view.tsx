'use client';

import type {
  NotificationCategory,
  NotificationList,
  NotificationPreference,
} from '@envvault/shared';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { EmptyState } from '@/components/feedback/states';
import { notify } from '@/components/feedback/toast';
import { Button } from '@/components/ui/button';
import { utc } from '@/features/integrations/status';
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
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-4">
      <section aria-labelledby="notifications-heading" className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <h1 id="notifications-heading" className="text-lg font-semibold">
            Notifications
          </h1>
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
              Mark all read
            </Button>
          ) : null}
        </div>
        {list.items.length === 0 ? (
          <EmptyState
            title="Nothing yet"
            description="Reviews, access changes, shares, rotations, alerts and integration events will appear here."
          />
        ) : (
          <ul className="divide-y rounded-md border" aria-label="Notifications">
            {list.items.map((n) => (
              <li key={n.id} className="flex flex-col gap-1 px-3 py-2 text-sm">
                <span className={n.readAt ? 'text-muted-foreground' : 'font-medium'}>
                  {isInternalPath(n.link) ? (
                    <Link
                      className="focus-ring underline"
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
                {n.body ? <span className="text-xs text-muted-foreground">{n.body}</span> : null}
                <span className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                  {utc(n.createdAt)}
                  {n.readAt ? null : (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        void read(n.id);
                      }}
                    >
                      Mark read
                    </Button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-labelledby="preferences-heading" className="flex flex-col gap-2">
        <h2 id="preferences-heading" className="text-base font-semibold">
          Preferences
        </h2>
        <p className="text-sm text-muted-foreground">
          These control in app notifications. Email is not available yet.
        </p>
        <ul className="flex flex-col gap-2 text-sm">
          {prefs.map((p) => (
            <li key={p.category}>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={p.inApp}
                  onChange={(e) => {
                    void toggle(p.category, e.target.checked);
                  }}
                />
                {CATEGORIES[p.category]}
              </label>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
