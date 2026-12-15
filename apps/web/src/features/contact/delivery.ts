import { z } from 'zod';

/**
 * Where contact messages go. Both values come from the environment so the
 * recipient address never ships in the repository or reaches the browser.
 */
const settingsSchema = z.object({
  RESEND_API_KEY: z.string().min(1),
  CONTACT_EMAIL_TO: z.email(),
});

export interface ContactSettings {
  apiKey: string;
  to: string;
}

export function contactSettings(
  source: Record<string, string | undefined> = process.env,
): ContactSettings | null {
  const parsed = settingsSchema.safeParse(source);
  return parsed.success
    ? { apiKey: parsed.data.RESEND_API_KEY, to: parsed.data.CONTACT_EMAIL_TO }
    : null;
}

export interface ContactMessage {
  name: string;
  email: string;
  message: string;
}

const RESEND_URL = 'https://api.resend.com/emails';
// Resend's shared test sender. It delivers only to the address that owns the
// Resend account, which is the single recipient this form has.
const SENDER = 'EnvVault contact <onboarding@resend.dev>';
const TIMEOUT_MS = 8000;

/** Sends one message. Resolves to false on any failure and logs nothing, so no message or key can leak. */
export async function deliverContactMessage(
  settings: ContactSettings,
  input: ContactMessage,
): Promise<boolean> {
  const text = [
    `From: ${input.name || '(no name given)'} <${input.email}>`,
    '',
    input.message,
  ].join('\n');
  try {
    const response = await fetch(RESEND_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${settings.apiKey}`,
        'content-type': 'application/json',
        'user-agent': 'envvault-web',
      },
      body: JSON.stringify({
        from: SENDER,
        to: [settings.to],
        reply_to: input.email,
        subject: 'EnvVault contact form',
        text,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: 'no-store',
    });
    return response.ok;
  } catch {
    return false;
  }
}

const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 3;
const MAX_TRACKED = 5000;
const recent = new Map<string, number[]>();

/**
 * Slows one visitor down. The count lives in this server instance only, so it
 * is a courtesy limit; the mail provider's daily quota is the hard ceiling.
 */
export function allowContactAttempt(key: string, now = Date.now()): boolean {
  const kept = (recent.get(key) ?? []).filter((at) => now - at < WINDOW_MS);
  if (kept.length >= MAX_PER_WINDOW) {
    recent.set(key, kept);
    return false;
  }
  if (recent.size >= MAX_TRACKED) recent.clear();
  recent.set(key, [...kept, now]);
  return true;
}

export function resetContactAttempts(): void {
  recent.clear();
}
