// VERSION-SKEW (PWA-464): the update prompt sits outside the root ErrorBoundary, so a crash of the app (a lost chunk
// of a replaced build, say) never hides a waiting update; the error screen's first action is a plain reload.
import { render, screen } from '@testing-library/preact';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../app', () => ({
  App: () => {
    throw new TypeError('Failed to fetch dynamically imported module: http://x/assets/OidcSession-old.js');
  },
}));

import { Root } from '../root';
import { updateReady } from '../pwa/updates';
import { skewFound } from '../pwa/versionSkew';

afterEach(() => {
  updateReady.value = false;
  skewFound.value = false;
  vi.restoreAllMocks();
});

describe('Root: the app inside the ErrorBoundary, the update prompt outside it', () => {
  it('a crashed app still shows a waiting update over its error screen', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    updateReady.value = true;
    render(<Root />);
    expect(screen.getByText('Something went wrong')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/new version/i);
  });

  it('a crash from a chunk of a replaced build shows the prompt too (no worker waits)', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    skewFound.value = true;
    render(<Root />);
    expect(screen.getByRole('status')).toHaveTextContent(/new version/i);
  });

  it("the error screen's first action is a plain reload (it clears nothing)", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reload = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, reload } as Location);
    render(<Root />);
    const buttons = screen.getAllByRole('button');
    expect(buttons[0]).toHaveTextContent(/^Reload$/);
    await userEvent.click(buttons[0]!);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
