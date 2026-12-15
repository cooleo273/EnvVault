'use server';

import { headers } from 'next/headers';
import { z } from 'zod';
import type { FormState } from '@/lib/form-state';
import { allowContactAttempt, contactSettings, deliverContactMessage } from './delivery';

const messageSchema = z.object({
  name: z.string().trim().max(100, 'Use 100 characters or fewer.'),
  email: z.email('Enter a valid email address.').max(254),
  message: z
    .string()
    .trim()
    .min(10, 'Write at least 10 characters.')
    .max(4000, 'Use 4000 characters or fewer.'),
});

const SENT: FormState = { status: 'success', message: 'Message sent. Thank you.' };

export async function sendContactMessageAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  // Hidden from people, so only an automated submission fills it in. It gets
  // the same answer as a real one and learns nothing.
  if (formData.get('website')) return SENT;

  const parsed = messageSchema.safeParse({
    name: formData.get('name') ?? '',
    email: formData.get('email') ?? '',
    message: formData.get('message') ?? '',
  });
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const field = String(issue.path[0]);
      fieldErrors[field] ??= issue.message;
    }
    return { status: 'error', message: 'Check the highlighted fields.', fieldErrors };
  }

  const settings = contactSettings();
  if (!settings) {
    return { status: 'error', message: 'The contact form is not switched on yet.' };
  }

  const forwarded = (await headers()).get('x-forwarded-for');
  const visitor = forwarded?.split(',')[0]?.trim() ?? 'unknown';
  if (!allowContactAttempt(visitor)) {
    return {
      status: 'error',
      message: 'Too many messages from this connection. Try again in a few minutes.',
    };
  }

  const delivered = await deliverContactMessage(settings, parsed.data);
  return delivered
    ? SENT
    : { status: 'error', message: 'The message could not be sent. Please try again later.' };
}
