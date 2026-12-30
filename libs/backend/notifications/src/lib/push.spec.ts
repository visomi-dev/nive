import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { expect, it, vi } from 'vitest';
import { generateVAPIDKeys } from 'web-push';

import { webPushConfig } from './config';
import { pushEndpoint } from './endpoint';
import { sendPush } from './sender';

it.each([
  'https://fcm.googleapis.com/push',
  'https://fcm.googleapis.com:443/push',
  'https://updates.push.services.mozilla.com/wpush/v2/token',
  'https://web.push.apple.com/token',
  'https://wns2.example.notify.windows.com/token',
])('allows supported HTTPS push endpoints: %s', (endpoint) => {
  expect(pushEndpoint(endpoint)).toBeInstanceOf(URL);
});

it.each([
  'http://fcm.googleapis.com/token',
  'https://fcm.googleapis.com:8443/token',
  'https://fcm.googleapis.com:65536/token',
  'https://127.0.0.1/token',
  'https://[::1]/token',
  'https://fcm.googleapis.com.evil.example/token',
  'https://push.apple.com/token',
  'https://otherpush.apple.com/token',
  'https://web.push.apple.com./token',
  'https://fcm.googleapis.com@localhost/token',
  'https://@fcm.googleapis.com/token',
  'https://name:password@fcm.googleapis.com/token',
  'https://fcm.googleapis.com\\@localhost/token',
  'https://fcm.googleapis.com/token#fragment',
  'https://fcm.googleapis.com/token\n',
  `https://fcm.googleapis.com/${'x'.repeat(2048)}`,
  `https://fcm.googleapis.com/${'"'.repeat(2020)}`,
])('rejects out-of-policy push endpoints: %s', (endpoint) => {
  expect(pushEndpoint(endpoint)).toBeUndefined();
});

it('validates both VAPID keys together and selects a safe subject', () => {
  const first = generateVAPIDKeys();
  const second = generateVAPIDKeys();
  const env = { WEB_PUSH_PUBLIC_KEY: first.publicKey, WEB_PUSH_PRIVATE_KEY: first.privateKey };

  expect(webPushConfig({})).toBeUndefined();
  expect(webPushConfig({ WEB_PUSH_PUBLIC_KEY: '', WEB_PUSH_PRIVATE_KEY: '' })).toBeUndefined();
  expect(webPushConfig(env, 'https://site.example.test')).toEqual({ ...first, subject: 'https://site.example.test' });
  expect(webPushConfig(env)?.subject).toBe('https://gonive.com');
  expect(webPushConfig(env, 'http://127.0.0.1:3000')?.subject).toBe('https://gonive.com');

  for (const invalid of [
    { WEB_PUSH_PUBLIC_KEY: first.publicKey },
    { WEB_PUSH_PRIVATE_KEY: first.privateKey },
    { ...env, WEB_PUSH_PRIVATE_KEY: second.privateKey },
    { ...env, WEB_PUSH_PRIVATE_KEY: 'invalid' },
    { ...env, WEB_PUSH_PUBLIC_KEY: `${first.publicKey}=` },
  ]) {
    expect(() => webPushConfig(invalid)).toThrow(/^web_push_configuration_invalid$/);
  }
});

it('rechecks endpoints before transport and produces stable, job-specific delivery headers', async () => {
  const config = { ...generateVAPIDKeys(), subject: 'https://site.example.test' };
  const keys = { p256dh: generateVAPIDKeys().publicKey, auth: randomBytes(16).toString('base64url') };
  const notice = { v: 1, kind: 'job-waiting', job: randomUUID() } as const;
  const transport = vi.fn<NonNullable<Parameters<typeof sendPush>[3]>>().mockResolvedValue(302);

  await expect(sendPush(config, { endpoint: 'https://localhost/push', keys }, notice, transport)).resolves.toBe(0);

  expect(transport).not.toHaveBeenCalled();

  const subscription = { endpoint: 'https://fcm.googleapis.com/push', keys };

  await expect(sendPush(config, subscription, notice, transport)).resolves.toBe(302);

  expect(transport).toHaveBeenCalledTimes(1);

  await sendPush(config, subscription, notice, transport);

  await sendPush(config, subscription, { ...notice, kind: 'job-finished' }, transport);

  await sendPush(config, subscription, { ...notice, job: randomUUID() }, transport);

  const headers = transport.mock.calls.map(([, request]) => request.headers);

  expect(headers[0]).toMatchObject({ TTL: 86400, Topic: expect.stringMatching(/^[\w-]{32}$/), Urgency: 'high' });
  expect(headers[1].Topic).toBe(headers[0].Topic);
  expect(headers[2].Topic).not.toBe(headers[0].Topic);
  expect(headers[3].Topic).not.toBe(headers[0].Topic);
});

it('can exercise encryption and delivery against an explicitly injected loopback receiver', async () => {
  const config = { ...generateVAPIDKeys(), subject: 'https://example.test' };
  const keys = { p256dh: generateVAPIDKeys().publicKey, auth: randomBytes(16).toString('base64url') };
  const subscription = { endpoint: 'https://web.push.apple.com/synthetic', keys };
  const received = vi.fn();
  const receiver = createServer((request, response) => {
    const chunks: Buffer[] = [];

    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      received(request.headers, Buffer.concat(chunks));
      response.statusCode = 410;
      response.end();
    });
  });

  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));

  try {
    const { port } = receiver.address() as AddressInfo;
    const result = await sendPush(config, subscription, { v: 1, kind: 'test' }, async (url, details) => {
      expect(url.hostname).toBe('web.push.apple.com');
      const response = await fetch(`http://127.0.0.1:${port}/push`, {
        method: details.method,
        headers: Object.fromEntries(Object.entries(details.headers).map(([key, value]) => [key, String(value)])),
        body: details.body ? new Uint8Array(details.body) : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });

      return response.status;
    });

    expect(result).toBe(410);
    expect(received).toHaveBeenCalledOnce();
    expect(received.mock.calls[0][0]).toMatchObject({ 'content-encoding': 'aes128gcm', ttl: '86400' });
    expect((received.mock.calls[0][1] as Buffer).includes('{"v":1,"kind":"test"}')).toBe(false);
  } finally {
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
  }
});
