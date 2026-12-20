import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { Duplex, PassThrough } from 'node:stream';

import { afterEach, expect, it } from 'vitest';

import { authenticateClient, authenticateServer } from './ipc-handshake';

const secret = Buffer.alloc(32, 17);
const wrongSecret = Buffer.alloc(32, 18);
const streams: Duplex[] = [];

function pair() {
  const upload = new PassThrough();
  const download = new PassThrough();
  const client = Duplex.from({ readable: download, writable: upload });
  const server = Duplex.from({ readable: upload, writable: download });

  for (const stream of [client, server, upload, download]) {
    stream.on('error', () => undefined);
  }

  streams.push(client, server);

  return { client, server };
}

async function receive(stream: Duplex): Promise<Buffer> {
  const [data] = await once(stream, 'data', { signal: AbortSignal.timeout(1000) });

  return data;
}

afterEach(() => {
  for (const stream of streams.splice(0)) {
    stream.destroy();
  }
});

it('authenticates both directions and leaves the stream ready for requests', async () => {
  const { client, server } = pair();

  await Promise.all([authenticateServer(server, secret), authenticateClient(client, secret)]);

  const request = receive(server);

  client.write('synthetic request');

  const bytes = await request;

  expect(bytes.toString()).toBe('synthetic request');
});

it('rejects a client that has the wrong secret', async () => {
  const { client, server } = pair();
  const authentication = Promise.allSettled([
    authenticateServer(server, secret),
    authenticateClient(client, wrongSecret),
  ]);
  const results = await authentication;

  expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
  expect(server.destroyed).toBe(true);
  expect(client.destroyed).toBe(true);
});

it('rejects a server proof made with the wrong secret', async () => {
  const { client, server } = pair();
  const hello = Buffer.concat([Buffer.of(1), Buffer.alloc(32, 42)]);
  const attempted = expect(authenticateClient(client, secret)).rejects.toThrow('agent_unavailable');

  const incoming = receive(server);

  server.write(hello);

  const reply = await incoming;
  const forged = createHmac('sha256', wrongSecret)
    .update('nive.ipc.server.v1')
    .update(reply.subarray(0, 32))
    .update(hello.subarray(1))
    .digest();

  server.write(forged);

  await attempted;

  expect(client.destroyed).toBe(true);
});

it.each([63, 65])('rejects a client frame of %i bytes', async (size) => {
  const { client, server } = pair();
  const rejected = expect(authenticateServer(server, secret)).rejects.toThrow('agent_unavailable');

  client.end(Buffer.alloc(size));

  await rejected;

  expect(server.destroyed).toBe(true);
});

it('rejects a server hello with an unknown version', async () => {
  const { client, server } = pair();
  const rejected = expect(authenticateClient(client, secret)).rejects.toThrow('agent_unavailable');

  server.write(Buffer.concat([Buffer.of(2), Buffer.alloc(32)]));

  await rejected;

  expect(client.destroyed).toBe(true);
});

it('closes when the peer cannot complete the handshake by the deadline', async () => {
  const { client } = pair();

  await expect(authenticateClient(client, secret, AbortSignal.timeout(25))).rejects.toThrow('agent_unavailable');

  expect(client.destroyed).toBe(true);
});

it('rejects a previously valid client proof after issuing a new nonce', async () => {
  const first = pair();
  const hello = receive(first.client);
  const accepted = authenticateServer(first.server, secret);
  const challenge = await hello;
  const clientNonce = Buffer.alloc(32, 4);
  const original = createHmac('sha256', secret)
    .update('nive.ipc.client.v1')
    .update(challenge.subarray(1))
    .update(clientNonce)
    .digest();
  const reply = Buffer.concat([clientNonce, original]);

  first.client.write(reply);

  await accepted;

  const second = pair();
  const nextHello = receive(second.client);
  const rejected = expect(authenticateServer(second.server, secret)).rejects.toThrow('agent_unavailable');
  const nextChallenge = await nextHello;

  expect(nextChallenge.equals(challenge)).toBe(false);

  second.client.write(reply);

  await rejected;
});
