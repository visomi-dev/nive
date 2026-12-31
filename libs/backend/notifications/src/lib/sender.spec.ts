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

it('propagates the delivery budget abort to the underlying HTTPS request', async () => {
  const deadline = new AbortController();
  const reason = new Error('synthetic delivery budget expired');
  const outgoing = new EventEmitter();
  const end = vi.fn();

  request.mockImplementationOnce((_url, { signal }: { signal: AbortSignal }) => {
    signal.addEventListener('abort', () => outgoing.emit('error', signal.reason), { once: true });

    return Object.assign(outgoing, { end });
  });

  const sending = sendPush(config, subscription, notice, undefined, deadline.signal);
  const rejected = expect(sending).rejects.toBe(reason);

  expect(end).toHaveBeenCalledOnce();
  deadline.abort(reason);

  await rejected;
});

it('uses the same topic for repeated delivery of a payment reference', async () => {
  const reference = '22222222-2222-4222-8222-222222222222';
  const payment = { v: 1, kind: 'payment', reference } as const;
  const transport = vi.fn<NonNullable<Parameters<typeof sendPush>[3]>>().mockResolvedValue(201);

  await sendPush(config, subscription, payment, transport);

  await sendPush(config, subscription, payment, transport);

  await sendPush(config, subscription, { ...payment, reference: '33333333-3333-4333-8333-333333333333' }, transport);

  const topics = transport.mock.calls.map(([, requestDetails]) => requestDetails.headers.Topic);

  expect(topics[0]).toMatch(/^[\w-]{32}$/);
  expect(topics[1]).toBe(topics[0]);
  expect(topics[2]).not.toBe(topics[0]);
});
