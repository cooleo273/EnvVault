'use server';

import {
  type NotificationPreferenceList,
  updateNotificationPreferencesInputSchema,
} from '@envvault/shared';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { failure, invalid, type SecretActionResult } from '@/features/secrets/action-helpers';
import { withApi } from '@/lib/api/server-api';

export async function markReadAction(id: unknown): Promise<SecretActionResult<null>> {
  const parsed = z.uuid().safeParse(id);
  if (!parsed.success) return { ok: false, message: 'Not found.' };
  try {
    await withApi((api) => api.markNotificationRead(parsed.data));
    revalidatePath('/notifications');
    return { ok: true, data: null };
  } catch (error) {
    return failure(error);
  }
}

export async function markAllReadAction(): Promise<SecretActionResult<null>> {
  try {
    await withApi((api) => api.markAllNotificationsRead());
    revalidatePath('/notifications');
    return { ok: true, data: null };
  } catch (error) {
    return failure(error);
  }
}

export async function savePreferencesAction(
  input: unknown,
): Promise<SecretActionResult<NotificationPreferenceList>> {
  const parsed = updateNotificationPreferencesInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  try {
    const data = await withApi((api) => api.updateNotificationPreferences(parsed.data));
    return { ok: true, data, message: 'Preferences saved.' };
  } catch (error) {
    return failure(error);
  }
}
