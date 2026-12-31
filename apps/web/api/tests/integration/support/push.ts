import { randomBytes, randomUUID } from 'node:crypto';

import type { PushSender } from '@nive/backend-notifications';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { authSchema, type BackupObjects } from '@visomi-stack/backend-db';
import { initializeObservability } from '@visomi-stack/web-backend-shared';
import { sql } from 'drizzle-orm';
import { afterAll, beforeEach, vi } from 'vitest';
import { generateVAPIDKeys } from 'web-push';

import { authenticationFixture } from './auth';

export const pushPath = '/notifications/push';

export function pushRegistration() {
  return {
    endpoint: `https://fcm.googleapis.com/push/${randomUUID()}`,
    keys: { p256dh: generateVAPIDKeys().publicKey, auth: randomBytes(16).toString('base64url') },
    locale: 'en' as const,
  };
}

export function pushFixture(backupObjects?: BackupObjects) {
  const { sessions } = authSchema;
  const webPush = { ...generateVAPIDKeys(), subject: 'https://example.test' };
  const sender = vi.fn<PushSender>();
  const lines: string[] = [];
  const spans = new InMemorySpanExporter();
  const observability = initializeObservability({
    service: 'web-api',
    version: '0.0.1',
    environment: 'test',
    destination: { write: (line) => lines.push(line) },
    spanExporter: spans,
  });
  const fixture = authenticationFixture({
    appOptions: { webPush, pushSender: sender, observability, paymentReminders: true, backupObjects },
  });

  afterAll(async () => {
    await observability.shutdown();
  });

  beforeEach(() => {
    sender.mockReset().mockResolvedValue(201);
  });

  async function sidFor(csrf: string): Promise<string> {
    const [session] = await fixture.db
      .select({ id: sessions.sid })
      .from(sessions)
      .where(sql`${sessions.sess}->>'csrf' = ${csrf}`);

    return session.id;
  }

  return { fixture, webPush, sender, lines, spans, observability, sidFor };
}
