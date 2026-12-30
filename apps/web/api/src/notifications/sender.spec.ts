import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';

import { expect, it, vi } from 'vitest';
import { generateVAPIDKeys } from 'web-push';

import { sendPush } from './sender';

const request = vi.hoisted(() => vi.fn());

vi.mock(import('node:https'), async (original) => {
  const https = await original();

  return { ...https, request };
});

const config = { ...generateVAPIDKeys(), subject: 'https://example.test' };
const subscription = {
  endpoint: 'https://fcm.googleapis.com/push/synthetic',
  keys: { p256dh: generateVAPIDKeys().publicKey, auth: randomBytes(16).toString('base64url') },
};
const notice = { v: 1, kind: 'test' } as const;

it.each([
  [201, 201],
  [undefined, 0],
])(
  'sends one bounded HTTPS request, reports status %s and discards the response body',
  async (statusCode, expected) => {
    const response = { statusCode, destroy: vi.fn() };
    const outgoing = new EventEmitter();
    const end = vi.fn();

    request.mockImplementationOnce((_url, _options, receive: (value: typeof response) => void) => {
      end.mockImplementation(() => receive(response));

      return Object.assign(outgoing, { end });
    });

    await expect(sendPush(config, subscription, notice)).resolves.toBe(expected);

    expect(request).toHaveBeenLastCalledWith(
      new URL(subscription.endpoint),
      {
        method: 'POST',
        headers: expect.objectContaining({ TTL: 86400 }),
        agent: false,
        signal: expect.any(AbortSignal),
      },
      expect.any(Function),
    );
    expect(end).toHaveBeenCalledExactlyOnceWith(expect.any(Buffer));
    expect(response.destroy).toHaveBeenCalledOnce();
  },
);

it('rejects delivery when the HTTPS request fails', async () => {
  const outgoing = new EventEmitter();
  const error = new Error('synthetic transport failure');
  const end = vi.fn(() => outgoing.emit('error', error));

  request.mockReturnValueOnce(Object.assign(outgoing, { end }));

  await expect(sendPush(config, subscription, notice)).rejects.toBe(error);
});
