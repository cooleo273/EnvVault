import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEAD_LINK_MESSAGE, ShareLink } from './share-link';

const API = 'http://localhost:4000';
const TOKEN = `evs_${'a'.repeat(43)}`;
const SYNTHETIC = 'synthetic-link-value-5d7f';
const fetchMock = vi.fn<typeof fetch>();

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const STATUS = {
  requiresAuthentication: false,
  expiresAt: '2026-12-09T10:00:00.000Z',
  remainingRetrievals: 1,
};
const RETRIEVED = {
  shareId: '0199f000-0000-7000-8000-0000000000f1',
  key: 'API_TOKEN',
  type: 'SECRET',
  version: 3,
  value: SYNTHETIC,
  remainingRetrievals: 0,
  expiresAt: STATUS.expiresAt,
};

function open(fragment: string) {
  window.history.replaceState(null, '', `/share${fragment}`);
}

function bodyOf(call: number): unknown {
  const body: unknown = fetchMock.mock.calls[call]?.[1]?.body;
  return JSON.parse(typeof body === 'string' ? body : 'null');
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('ShareLink', () => {
  it('takes the token out of the address bar and only inspects the link', async () => {
    fetchMock.mockResolvedValue(json(200, STATUS));
    open(`#${TOKEN}`);
    render(<ShareLink apiUrl={API} signedIn={false} />);

    expect(await screen.findByRole('button', { name: 'Reveal value' })).toBeInTheDocument();
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain(TOKEN);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`${API}/api/v1/share-links/inspect`);
    expect(init).toMatchObject({ method: 'POST', cache: 'no-store', credentials: 'omit' });
    expect(bodyOf(0)).toEqual({ token: TOKEN });
    expect(screen.getByText('Not required')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(SYNTHETIC);
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
  });

  it('reveals on an explicit click, straight from the API, and clears on hide', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValueOnce(json(200, STATUS)).mockResolvedValueOnce(json(200, RETRIEVED));
    open(`#${TOKEN}`);
    render(<ShareLink apiUrl={API} signedIn={false} />);
    await user.click(await screen.findByRole('button', { name: 'Reveal value' }));

    await user.click(await screen.findByRole('button', { name: 'Show API_TOKEN' }));
    expect(screen.getByTestId('shared-value')).toHaveTextContent(SYNTHETIC);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(`${API}/api/v1/share-links/retrieve`);
    expect(bodyOf(1)).toEqual({ token: TOKEN });
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);

    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(document.body).not.toHaveTextContent(SYNTHETIC);
    expect(screen.getByRole('status')).toHaveTextContent('The link has been used up.');
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });

  it('gives one message for every link that cannot be opened', async () => {
    fetchMock.mockResolvedValue(json(404, { error: { code: 'SHARE_NOT_AVAILABLE' } }));
    open(`#${TOKEN}`);
    render(<ShareLink apiUrl={API} signedIn={false} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(DEAD_LINK_MESSAGE);
    expect(screen.queryByRole('button', { name: 'Reveal value' })).not.toBeInTheDocument();
  });

  it('asks a signed out visitor to sign in without carrying the token along', async () => {
    fetchMock.mockResolvedValue(json(200, { ...STATUS, requiresAuthentication: true }));
    open(`#${TOKEN}`);
    render(<ShareLink apiUrl={API} signedIn={false} />);
    expect(await screen.findByText(/Sign in, then open the link again/)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Sign in' });
    expect(link).toHaveAttribute('href', '/login');
    expect(screen.queryByRole('button', { name: 'Reveal value' })).not.toBeInTheDocument();
    expect(document.documentElement.innerHTML).not.toContain(TOKEN);
  });

  it('opens a member only link through the uncached route of this app when signed in', async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(json(200, { ...STATUS, requiresAuthentication: true }))
      .mockResolvedValueOnce(json(200, RETRIEVED));
    open(`#${TOKEN}`);
    render(<ShareLink apiUrl={API} signedIn />);
    await user.click(await screen.findByRole('button', { name: 'Reveal value' }));
    await waitFor(() => {
      expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/share-links/retrieve');
    });
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ credentials: 'same-origin' });
    expect(await screen.findByLabelText('Value hidden')).toBeInTheDocument();
  });

  it('shows nothing and calls nothing without a well formed token', async () => {
    open('#not-a-token');
    render(<ShareLink apiUrl={API} signedIn={false} />);
    expect(await screen.findByText(/Open the complete link/)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
  });
});
