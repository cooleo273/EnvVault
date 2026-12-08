import type { RetrievedShare } from '@envvault/shared';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SHARED_VALUE_LIFETIME_MS, SharedValueReveal } from './shared-value';

const SYNTHETIC = 'synthetic-shared-value-9c4e';

function retrieved(remainingRetrievals: number): RetrievedShare {
  return {
    shareId: '0199f000-0000-7000-8000-0000000000f1',
    key: 'API_TOKEN',
    type: 'SECRET',
    version: 3,
    value: SYNTHETIC,
    remainingRetrievals,
    expiresAt: '2026-12-09T10:00:00.000Z',
  };
}

function setVisibility(state: 'hidden' | 'visible') {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

async function revealAndShow(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Reveal API_TOKEN' }));
  await user.click(await screen.findByRole('button', { name: 'Show API_TOKEN' }));
  expect(screen.getByTestId('shared-value')).toHaveTextContent(SYNTHETIC);
}

afterEach(() => {
  setVisibility('visible');
  vi.useRealTimers();
});

describe('SharedValueReveal', () => {
  it('retrieves only on an explicit click and keeps the value masked until asked', async () => {
    const user = userEvent.setup();
    const retrieve = vi.fn().mockResolvedValue({ ok: true, data: retrieved(1) });
    render(<SharedValueReveal secretKey="API_TOKEN" remaining={2} retrieve={retrieve} />);
    expect(retrieve).not.toHaveBeenCalled();
    expect(screen.getByText('2 retrievals left.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Reveal API_TOKEN' }));
    expect(retrieve).toHaveBeenCalledTimes(1);
    expect(await screen.findByLabelText('Value hidden')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(SYNTHETIC);
    expect(screen.getByRole('status')).toHaveTextContent('1 retrieval left.');

    await user.click(screen.getByRole('button', { name: 'Show API_TOKEN' }));
    expect(screen.getByTestId('shared-value')).toHaveTextContent(SYNTHETIC);
  });

  it('clears the value when the tab is hidden', async () => {
    const user = userEvent.setup();
    const retrieve = vi.fn().mockResolvedValue({ ok: true, data: retrieved(0) });
    render(<SharedValueReveal secretKey="API_TOKEN" remaining={1} retrieve={retrieve} />);
    await revealAndShow(user);

    act(() => {
      setVisibility('hidden');
    });
    expect(document.body).not.toHaveTextContent(SYNTHETIC);
    expect(screen.getByText('The value was cleared from this page.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reveal API_TOKEN' })).toBeDisabled();
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
  });

  it('clears the value when the page is left and after the visibility period', async () => {
    const user = userEvent.setup();
    const retrieve = vi.fn().mockResolvedValue({ ok: true, data: retrieved(3) });
    render(<SharedValueReveal secretKey="API_TOKEN" remaining={4} retrieve={retrieve} />);
    await revealAndShow(user);
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(document.body).not.toHaveTextContent(SYNTHETIC);

    vi.useFakeTimers({ shouldAdvanceTime: true });
    const timed = userEvent.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) });
    await revealAndShow(timed);
    act(() => {
      vi.advanceTimersByTime(SHARED_VALUE_LIFETIME_MS + 1);
    });
    expect(document.body).not.toHaveTextContent(SYNTHETIC);
  });

  it('removes the value from the page on demand and on unmount', async () => {
    const user = userEvent.setup();
    const retrieve = vi.fn().mockResolvedValue({ ok: true, data: retrieved(1) });
    const { unmount } = render(
      <SharedValueReveal secretKey="API_TOKEN" remaining={2} retrieve={retrieve} />,
    );
    await revealAndShow(user);
    await user.click(screen.getByRole('button', { name: 'Clear now' }));
    expect(document.body).not.toHaveTextContent(SYNTHETIC);
    await revealAndShow(user);
    unmount();
    expect(document.body).not.toHaveTextContent(SYNTHETIC);
  });

  it('says so when the share is no longer available', async () => {
    const user = userEvent.setup();
    const retrieve = vi.fn().mockResolvedValue({
      ok: false,
      code: 'SHARE_NOT_AVAILABLE',
      message: 'This share is no longer available.',
    });
    render(<SharedValueReveal secretKey="API_TOKEN" remaining={1} retrieve={retrieve} />);
    await user.click(screen.getByRole('button', { name: 'Reveal API_TOKEN' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer available');
    expect(screen.getByRole('button', { name: 'Reveal API_TOKEN' })).toBeDisabled();
  });
});
