import { beforeEach, describe, expect, it, vi } from 'vitest';

const connection = vi.fn();
const getSession = vi.fn();

vi.mock('server-only', () => ({}));
vi.mock('next/server', () => ({ connection }));
vi.mock('./server', () => ({ getAuth: () => ({ getSession }) }));

const { getSessionUser } = await import('./session');

describe('getSessionUser', () => {
  beforeEach(() => {
    connection.mockReset().mockResolvedValue(undefined);
    getSession.mockReset();
  });

  it('returns the signed in user', async () => {
    getSession.mockResolvedValue({
      data: { user: { id: 'u1', email: 'ada@example.com', name: 'Ada', emailVerified: true } },
    });
    await expect(getSessionUser()).resolves.toMatchObject({ id: 'u1', name: 'Ada' });
  });

  it('treats a session that cannot be read as signed out', async () => {
    getSession.mockRejectedValue(new Error('cookies cannot be changed here'));
    await expect(getSessionUser()).resolves.toBeNull();
  });

  it('lets the request time signal through, so no page is built as signed out', async () => {
    const signal = new Error('render at request time');
    connection.mockRejectedValue(signal);
    await expect(getSessionUser()).rejects.toBe(signal);
    expect(getSession).not.toHaveBeenCalled();
  });
});
