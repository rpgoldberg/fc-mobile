import { act, render, screen } from '@testing-library/preact';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const updates = vi.hoisted(() => ({ applyUpdate: vi.fn(async () => undefined), reloadToLatest: vi.fn(async () => undefined) }));
vi.mock('../updates', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../updates')>()),
  applyUpdate: updates.applyUpdate,
  reloadToLatest: updates.reloadToLatest,
}));

import { updateReady } from '../updates';
import { RETRY_MS, UpdatePrompt } from '../UpdatePrompt';
import { skewFound } from '../versionSkew';

beforeEach(() => {
  updateReady.value = false;
  skewFound.value = false;
  updates.applyUpdate.mockClear();
  updates.reloadToLatest.mockClear();
});

describe('UpdatePrompt, VERSION-SKEW: a chunk of this build is gone from the server', () => {
  it('offers the reload though no new worker waits; Reload reloads into the newest build there is', async () => {
    skewFound.value = true;
    render(<UpdatePrompt />);
    expect(screen.getByRole('status')).toHaveTextContent(/new version/i);
    await userEvent.click(screen.getByRole('button', { name: /reload/i }));
    expect(updates.reloadToLatest).toHaveBeenCalledTimes(1);
    expect(updates.applyUpdate).not.toHaveBeenCalled();
  });

  it('a waiting worker wins: Reload applies it', async () => {
    skewFound.value = true;
    updateReady.value = true;
    render(<UpdatePrompt />);
    await userEvent.click(screen.getByRole('button', { name: /reload/i }));
    expect(updates.applyUpdate).toHaveBeenCalledTimes(1);
  });
});

describe('UpdatePrompt', () => {
  it('shows nothing until a new version is waiting', () => {
    const { container } = render(<UpdatePrompt />);
    expect(container.innerHTML).toBe('');
  });

  it('offers the reload, which applies the waiting version', async () => {
    updateReady.value = true;
    render(<UpdatePrompt />);
    expect(screen.getByRole('status')).toHaveTextContent(/new version/i);
    await userEvent.click(screen.getByRole('button', { name: /reload/i }));
    expect(updates.applyUpdate).toHaveBeenCalledTimes(1);
  });

  it('says so while the reload is under way', async () => {
    updates.applyUpdate.mockImplementationOnce(() => new Promise(() => {}));
    updateReady.value = true;
    render(<UpdatePrompt />);
    await userEvent.click(screen.getByRole('button', { name: /reload/i }));
    expect(screen.getByRole('button', { name: /updating/i })).toBeDisabled();
  });

  it('offers the reload again if the new build has not taken over in time', async () => {
    vi.useFakeTimers();
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      updates.applyUpdate.mockImplementationOnce(() => new Promise(() => {}));
      updateReady.value = true;
      render(<UpdatePrompt />);
      await user.click(screen.getByRole('button', { name: /reload/i }));
      await act(async () => void (await vi.advanceTimersByTimeAsync(RETRY_MS - 1)));
      expect(screen.getByRole('button', { name: /updating/i })).toBeDisabled();
      await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
      await user.click(screen.getByRole('button', { name: /reload/i }));
      expect(updates.applyUpdate).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
