import type { Metadata } from 'next';
import { NotificationsView } from '@/features/notifications/notifications-view';
import { withApi } from '@/lib/api/server-api';
import { handleApiFailure } from '@/lib/workspaces/server';

export const metadata: Metadata = { title: 'Notifications' };

export default async function Page() {
  const { list, preferences } = await withApi(async (api) => {
    const [found, prefs] = await Promise.all([
      api.notifications({ pageSize: 50 }),
      api.notificationPreferences(),
    ]);
    return { list: found, preferences: prefs.items };
  }).catch((error: unknown) => handleApiFailure(error, '/notifications'));
  return <NotificationsView list={list} preferences={preferences} />;
}
