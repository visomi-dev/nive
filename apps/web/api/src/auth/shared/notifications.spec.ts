import { AuthMail } from '@visomi-stack/backend-shared';
import { expect, it, vi } from 'vitest';

import { config, quietMail, storage } from '../../../tests/support/auth-state';
import { authService } from '../../../tests/support/injection';
import { SecurityNotifications } from '../shared/notifications';

it('skips a security notice when no previous email exists', async () => {
  const notifications = authService(SecurityNotifications, storage().db, config, [
    { provide: AuthMail, useValue: quietMail },
  ]);
  const sent = await notifications.notify(null, 'password_changed', 'en');

  expect(sent).toBe(false);
});

it('sends a security notice in the resolved mail locale', async () => {
  const notice = vi.fn();
  const notifications = authService(SecurityNotifications, storage().db, config, [
    { provide: AuthMail, useValue: { notice } },
  ]);

  await expect(notifications.notify('synthetic@example.test', 'password_changed', 'es')).resolves.toBe(true);

  expect(notice).toHaveBeenCalledExactlyOnceWith('synthetic@example.test', 'password_changed', 'es');
});
