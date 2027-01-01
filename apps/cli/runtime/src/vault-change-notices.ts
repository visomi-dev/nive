import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import { connectAgent, frames, sendMessage } from './ipc-transport';
import { reportedBatchNotices, type ReportedNotice } from './vault-outbox';
import { localHouseholdScope } from './vault-snapshot';

const details = z.strictObject({ status: z.literal('notice_details'), notices: reportedBatchNotices });

export async function readChangeNoticeDetails(
  directory: string,
  notices: readonly ReportedNotice[],
  signal: AbortSignal,
  household?: { scopeId?: string },
): Promise<readonly ReportedNotice[]> {
  try {
    const scope = await (household && localHouseholdScope(directory, household.scopeId));
    const name = scope ? `household-${scope}.json.changes` : 'vault.json.changes';
    const file = await stat(join(directory, name));

    // The empty manifest is smaller than a single encrypted record.
    if (file.size < 64) {
      return notices;
    }

    const request = { kind: 'batch-notice-details', ids: notices.map(({ id }) => id) };
    const socket = await connectAgent(directory, signal);

    if (!socket) {
      return notices;
    }

    const deadline = setTimeout(() => socket.destroy(), 2000);

    deadline.unref();

    try {
      await sendMessage(socket, household ? { kind: 'household', scopeId: scope, command: request } : request);

      for await (const frame of frames(socket)) {
        const reply = details.safeParse(frame);
        const messages = new Map(reply.data?.notices.map(({ id, message }) => [id, message]));

        return notices.map((notice) => {
          const message = messages.get(notice.id);

          return message ? { ...notice, message } : notice;
        });
      }
    } finally {
      clearTimeout(deadline);
      socket.destroy();
    }
  } catch {
    // Older agents and unavailable sidecars still deliver the original notice.
  }

  return notices;
}
