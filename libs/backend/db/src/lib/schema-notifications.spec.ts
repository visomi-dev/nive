import { getTableConfig } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';

import { sessions, users } from './schema-auth';
import { pushSubscriptions } from './schema-notifications';

it('stores one push endpoint per session with cascading owner and session references', () => {
  const table = getTableConfig(pushSubscriptions);
  const [owner, session] = table.foreignKeys;

  expect(table.name).toBe('notification_push_subscriptions');
  expect(pushSubscriptions.id).toMatchObject({ primary: true, notNull: true, hasDefault: true });
  expect(pushSubscriptions.sessionId).toMatchObject({ notNull: true, isUnique: true });
  expect(pushSubscriptions.endpoint).toMatchObject({ notNull: true, isUnique: true });
  expect(owner.onDelete).toBe('cascade');
  expect(owner.reference()).toMatchObject({
    columns: [pushSubscriptions.userId],
    foreignColumns: [users.id],
    foreignTable: users,
  });
  expect(session.onDelete).toBe('cascade');
  expect(session.reference()).toMatchObject({
    columns: [pushSubscriptions.sessionId],
    foreignColumns: [sessions.sid],
    foreignTable: sessions,
  });
  expect(table.indexes[0].config).toMatchObject({
    name: 'notification_push_subscriptions_user_idx',
    columns: [{ name: 'user_id' }],
  });
  expect(table.checks.map(({ name }) => name)).toEqual([
    'notification_push_endpoint_format',
    'notification_push_p256dh_format',
    'notification_push_auth_format',
    'notification_push_locale',
  ]);
});
