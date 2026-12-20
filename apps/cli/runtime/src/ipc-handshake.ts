import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Duplex } from 'node:stream';

const nonceSize = 32;
const proofSize = 32;
const version = 1;

function readFrame(socket: Duplex, size: number, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off('readable', readable);
      socket.off('end', fail);
      socket.off('close', fail);
      socket.off('error', fail);
      signal.removeEventListener('abort', fail);
    };
    const fail = () => {
      cleanup();
      reject(new Error('agent_unavailable'));
    };
    const readable = () => {
      if (socket.readableLength > size) {
        fail();

        return;
      }

      const frame: Buffer | null = socket.read(size);

      if (!frame) {
        return;
      }

      if (frame.length !== size || socket.readableLength !== 0) {
        fail();

        return;
      }

      cleanup();
      resolve(frame);
    };

    socket.on('readable', readable);
    socket.once('end', fail);
    socket.once('close', fail);
    socket.once('error', fail);
    signal.addEventListener('abort', fail, { once: true });

    if (signal.aborted || socket.destroyed || socket.readableEnded) {
      fail();
    } else {
      readable();
    }
  });
}

function proof(secret: Buffer, role: 'client' | 'server', first: Buffer, second: Buffer) {
  return createHmac('sha256', secret).update(`nive.ipc.${role}.v1`).update(first).update(second).digest();
}

export async function authenticateClient(socket: Duplex, secret: Buffer, signal = AbortSignal.timeout(2000)) {
  try {
    const hello = await readFrame(socket, 1 + nonceSize, signal);

    if (hello[0] !== version) {
      throw new Error('agent_unavailable');
    }

    const serverNonce = hello.subarray(1);
    const clientNonce = randomBytes(nonceSize);

    socket.write(Buffer.concat([clientNonce, proof(secret, 'client', serverNonce, clientNonce)]));

    const reply = await readFrame(socket, proofSize, signal);

    if (!timingSafeEqual(reply, proof(secret, 'server', clientNonce, serverNonce))) {
      throw new Error('agent_unavailable');
    }
  } catch {
    socket.destroy();

    throw new Error('agent_unavailable');
  }
}

export async function authenticateServer(socket: Duplex, secret: Buffer, signal = AbortSignal.timeout(2000)) {
  try {
    const serverNonce = randomBytes(nonceSize);

    socket.write(Buffer.concat([Buffer.from([version]), serverNonce]));

    const reply = await readFrame(socket, nonceSize + proofSize, signal);
    const clientNonce = reply.subarray(0, nonceSize);

    if (!timingSafeEqual(reply.subarray(nonceSize), proof(secret, 'client', serverNonce, clientNonce))) {
      throw new Error('agent_unavailable');
    }

    socket.write(proof(secret, 'server', clientNonce, serverNonce));
  } catch {
    socket.destroy();

    throw new Error('agent_unavailable');
  }
}
