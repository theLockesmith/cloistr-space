/**
 * @fileoverview The header's notification bell, now the shared @cloistr/ui one.
 *
 * Space used to draw its own badge in the header's children slot, and a second,
 * dead bell sat in an unused SubHeader. The shared Header draws one bell from a
 * NotificationProvider; Space supplies the count, the link and the click.
 *
 * These render the real shared Header, not a stub: the behaviour at issue
 * (link vs button, plain click vs Ctrl-click) lives in @cloistr/ui, and a stub
 * would pass without proving Space wired it.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Header } from '@cloistr/ui/components';
import { AuthProvider } from '@cloistr/auth';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const mentions = vi.hoisted(() => ({ unreadCount: 0 }));
vi.mock('@/services/activity/useMentions', () => ({
  useMentions: () => ({ unreadCount: mentions.unreadCount }),
}));

import { SpaceNotificationProvider } from './SpaceNotifications';

afterEach(cleanup);

function renderHeader(unreadCount: number) {
  mentions.unreadCount = unreadCount;
  return render(
    <AuthProvider>
      <MemoryRouter initialEntries={['/social']}>
        <SpaceNotificationProvider>
          <Header activeServiceId="space" auth={{ authenticated: true, pubkey: 'a'.repeat(64) }} />
          <Routes>
            <Route path="/social" element={<p>social page</p>} />
            <Route path="/notifications" element={<p>notifications page</p>} />
          </Routes>
        </SpaceNotificationProvider>
      </MemoryRouter>
    </AuthProvider>
  );
}

describe('header notification bell', () => {
  it('shows the unread mention count and links to the notifications page', () => {
    renderHeader(3);

    const bell = screen.getByRole('link', { name: '3 unread notifications' });
    expect(bell.getAttribute('href')).toBe('/notifications');
    expect(bell.textContent).toContain('3');
  });

  it('shows no number at zero', () => {
    // A permanent "0" trains people to ignore the thing meant to catch their eye.
    renderHeader(0);

    const bell = screen.getByRole('link', { name: 'No unread notifications' });
    expect(bell.textContent).toBe('');
  });

  it('caps the number at 99+', () => {
    renderHeader(214);
    expect(screen.getByRole('link', { name: '214 unread notifications' }).textContent).toBe('99+');
  });

  it('a plain click navigates inside the app, without a page reload', () => {
    renderHeader(3);

    const followedByBrowser = fireEvent.click(screen.getByRole('link', { name: /notifications/ }));

    // fireEvent returns false when the default (a full page load of the href)
    // was prevented. A reload would drop relay connections and decrypted state.
    expect(followedByBrowser, 'plain click fell through to a full page load').toBe(false);
    expect(screen.getByText('notifications page')).toBeTruthy();
    expect(screen.queryByText('social page')).toBeNull();
  });

  it('a Ctrl-click is left to the browser, to open a new tab', () => {
    renderHeader(3);

    const followedByBrowser = fireEvent.click(screen.getByRole('link', { name: /notifications/ }), {
      ctrlKey: true,
    });

    expect(followedByBrowser).toBe(true);
    expect(screen.getByText('social page')).toBeTruthy();
  });
});

describe('layout wiring', () => {
  const layout = readFileSync(join(__dirname, 'MainLayout.tsx'), 'utf8');

  it('the shared header sits inside the provider, on every route', () => {
    // Notifications are a property of the USER, not the page.
    expect(layout).toMatch(/<SpaceNotificationProvider>\s*(\{\/\*[\s\S]*?\*\/\}\s*)?<UnifiedHeader/);
  });

  it('Space draws no bell of its own next to the shared one', () => {
    expect(layout).not.toMatch(/NotificationBadge/);
    expect(layout).not.toMatch(/<SubHeader/);
  });
});

describe('notifications page', () => {
  const view = readFileSync(join(__dirname, '..', 'activity', 'NotificationsView.tsx'), 'utf8');

  it('marking all read is reachable', () => {
    expect(view).toMatch(/markAllAsRead/);
  });

  it('mark-all is only offered when there is something to mark', () => {
    // A permanently available "mark all read" on an empty list is a control
    // that cannot do anything.
    expect(view).toMatch(/unreadCount > 0 && \(/);
  });
});
