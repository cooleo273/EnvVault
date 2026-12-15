import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  allowContactAttempt,
  contactSettings,
  deliverContactMessage,
  resetContactAttempts,
} from './delivery';

const SETTINGS = { apiKey: 'test-key', to: 'owner@example.com' };
const MESSAGE = { name: 'Ada', email: 'ada@example.com', message: 'Hello there, a question.' };

describe('contactSettings', () => {
  it('is null until both values are present and valid', () => {
    expect(contactSettings({})).toBeNull();
    expect(contactSettings({ RESEND_API_KEY: 'k' })).toBeNull();
    expect(contactSettings({ RESEND_API_KEY: 'k', CONTACT_EMAIL_TO: 'nope' })).toBeNull();
    expect(contactSettings({ RESEND_API_KEY: 'k', CONTACT_EMAIL_TO: 'owner@example.com' })).toEqual(
      { apiKey: 'k', to: 'owner@example.com' },
    );
  });
});

describe('deliverContactMessage', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fetchMock.mockReset();
  });

  it('sends to the configured recipient with the visitor as reply address', async () => {
    fetchMock.mockResolvedValue(new Response('{"id":"1"}', { status: 200 }));
    await expect(deliverContactMessage(SETTINGS, MESSAGE)).resolves.toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.resend.com/emails');
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.to).toEqual(['owner@example.com']);
    expect(body.reply_to).toBe('ada@example.com');
    expect(body.text).toContain('Hello there, a question.');
  });

  it('reports failure when the provider refuses or cannot be reached', async () => {
    fetchMock.mockResolvedValue(new Response('{"message":"denied"}', { status: 403 }));
    await expect(deliverContactMessage(SETTINGS, MESSAGE)).resolves.toBe(false);
    fetchMock.mockRejectedValue(new Error('network down'));
    await expect(deliverContactMessage(SETTINGS, MESSAGE)).resolves.toBe(false);
  });
});

describe('allowContactAttempt', () => {
  beforeEach(() => {
    resetContactAttempts();
  });

  it('allows three attempts per visitor in ten minutes', () => {
    const start = 1_000_000;
    expect(allowContactAttempt('a', start)).toBe(true);
    expect(allowContactAttempt('a', start + 1)).toBe(true);
    expect(allowContactAttempt('a', start + 2)).toBe(true);
    expect(allowContactAttempt('a', start + 3)).toBe(false);
    expect(allowContactAttempt('b', start + 3)).toBe(true);
    expect(allowContactAttempt('a', start + 10 * 60 * 1000 + 5)).toBe(true);
  });
});
