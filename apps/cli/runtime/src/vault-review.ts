import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';

import { z } from 'zod';

import { send, sendMessage, type frames } from './ipc-transport';
import type { Notice } from './vault-protocol';

const approval = z.strictObject({ digest: z.hash('sha256') });

export type OnNotice = (value: Notice, signal: AbortSignal) => Promise<boolean | string | void>;

function isInteractiveReview(notice: Extract<Notice, { approvalDigest: string }>) {
  return Boolean(notice.financeReview ?? notice.householdReview?.summaryLines ?? notice.householdReview?.personal);
}

async function answerNotice(socket: Duplex, notice: Notice, signal: AbortSignal, onNotice?: OnNotice) {
  const confirmed = await onNotice?.(notice, signal);

  signal.throwIfAborted();

  if ('approvalDigest' in notice) {
    if (typeof confirmed !== 'string') {
      return false;
    }

    send(socket, { digest: confirmed });
  }

  if ('recoverySaved' in notice) {
    if (!confirmed) {
      throw new Error('cancelled');
    }

    send(socket, { saved: true });
  }

  return true;
}

export async function readAfterNotice(
  socket: Duplex,
  iterator: ReturnType<typeof frames>,
  notice: Notice,
  signal: AbortSignal,
  onNotice?: OnNotice,
) {
  if (!('approvalDigest' in notice) || !isInteractiveReview(notice)) {
    const proceed = await answerNotice(socket, notice, signal, onNotice);

    return proceed ? iterator.next() : undefined;
  }

  // A lock reply interrupts an in-progress review, including terminal pagination.
  const review = new AbortController();
  const reply = iterator.next();
  const answer = answerNotice(socket, notice, AbortSignal.any([signal, review.signal]), onNotice).then((proceed) =>
    proceed ? reply : undefined,
  );

  try {
    const result = await Promise.race([reply, answer]);

    return result;
  } finally {
    review.abort();
  }
}

export async function waitForApproval(
  socket: Socket,
  iterator: ReturnType<typeof frames>,
  notice: Extract<Notice, { approvalDigest: string }>,
  {
    signal,
    connectionSignal,
    connectionIdleMs,
  }: {
    signal: AbortSignal;
    connectionSignal: AbortSignal;
    connectionIdleMs: number;
  },
) {
  let lockError = 'household_import_locked';

  if (notice.financeReview) {
    lockError = 'locked';
  } else if (notice.householdReview?.personal) {
    lockError = 'household_share_locked';
  }

  let waitingForReview = false;
  const cancel = () => {
    if (waitingForReview && !connectionSignal.aborted && !socket.destroyed) {
      send(socket, { error: lockError });
      socket.destroySoon();
    } else {
      socket.destroy();
    }
  };

  signal.addEventListener('abort', cancel, { once: true });

  try {
    signal.throwIfAborted();

    await sendMessage(socket, { notice });

    signal.throwIfAborted();

    if (isInteractiveReview(notice)) {
      waitingForReview = true;
      socket.setTimeout(0);
    }

    const frame = await iterator.next();

    signal.throwIfAborted();

    return approval.safeParse(frame.value).data?.digest;
  } finally {
    signal.removeEventListener('abort', cancel);

    if (waitingForReview && !socket.destroyed) {
      socket.setTimeout(connectionIdleMs);
    }
  }
}
