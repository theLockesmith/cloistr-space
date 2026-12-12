/**
 * @fileoverview Feeds the shared header's notification bell.
 *
 * The bell itself belongs to @cloistr/ui's Header, which draws it from
 * whatever NotificationProvider sits above it. Space supplies three things:
 *
 * - unreadCount: unread mentions. Notifications are a property of the user,
 *   not the page, so this wraps the header on every route. The bell renders
 *   no number at zero and caps at 99+ (both in @cloistr/ui).
 * - href: the notifications page, so the bell is a real link and a
 *   middle-click or Ctrl/Cmd-click opens it in a new tab.
 * - onOpen: a plain click navigates inside the app instead of reloading the
 *   whole page, which would drop relay connections and the decrypted state.
 */

import { useMemo, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { NotificationProvider } from '@cloistr/ui/components';
import { useMentions } from '@/services/activity/useMentions';

export const NOTIFICATIONS_PATH = '/notifications';

export function SpaceNotificationProvider({ children }: { children: ReactNode }) {
  // A count, not a list: the bell only needs to know whether there is anything.
  const { unreadCount } = useMentions({ limit: 50 });
  const navigate = useNavigate();

  const value = useMemo(
    () => ({
      unreadCount,
      href: NOTIFICATIONS_PATH,
      onOpen: () => navigate(NOTIFICATIONS_PATH),
    }),
    [unreadCount, navigate]
  );

  return <NotificationProvider value={value}>{children}</NotificationProvider>;
}
