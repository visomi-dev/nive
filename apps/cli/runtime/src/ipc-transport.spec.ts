import { PassThrough } from 'node:stream';

import { maxPersonalImportCandidates, maxPersonalImportRows } from '@nive/finance';
import { expect, it } from 'vitest';

import { applyFinanceCommand, financeReply } from './finance-protocol';
import { runtimeImportPlanSchema } from './import-plan';
import { frames, sendMessage } from './ipc-transport';

const syntheticId = (value: number) => `10000000-0000-4000-8000-${String(value).padStart(12, '0')}`;

function largeImportPlan() {
  const targets = Array.from({ length: maxPersonalImportRows * maxPersonalImportCandidates }, (_, i) => ({
    id: syntheticId(i + 2),
    date: '2026-01-15',
    note: '📄'.repeat(60),
    bankReferences: [`SYNTHETIC-${i}`],
  }));
  const rows = Array.from({ length: maxPersonalImportRows }, (_, i) => {
    const position = { group: 1, row: i + 1 };
    const start = i * maxPersonalImportCandidates;

    return {
      position,
      sourceIdentity: { kind: 'batch', digest: 'a'.repeat(64), position },
      reason: 'possible_match',
      allowedChoices: ['post', 'skip', 'link'],
      competingPositions: [],
      candidateIds: targets.slice(start, start + maxPersonalImportCandidates).map(({ id }) => id),
    };
  });

  return runtimeImportPlanSchema.parse({
    version: 1,
    batch: {
      requestId: syntheticId(0),
      groups: [
        {
          account: { id: syntheticId(1) },
          budgets: [],
          rows: rows.map(({ position }) => ({
            source: { format: 'csv', row: position.row + 1 },
            kind: 'expense',
            date: '2026-01-15',
            currency: 'MXN',
            amountMinor: String(position.row),
            note: 'Synthetic',
            category: null,
            needsReview: false,
          })),
        },
      ],
    },
    rowOptions: [],
    rows,
    baseRevision: 1,
    accounts: [{ id: syntheticId(1), name: 'Synthetic cash' }],
    targets,
  });
}

it('reassembles prepared and submitted 2,000-row plans across 4 MB IPC frames', async () => {
  const socket = new PassThrough();
  const plan = largeImportPlan();
  const reply = financeReply.parse({ status: 'prepared', plan });
  const command = applyFinanceCommand.parse({ kind: 'apply-plan', plan });
  const collect = async () => {
    const received = [];

    for await (const message of frames(socket)) {
      received.push(message);
    }

    return received;
  };
  const received = collect();

  expect(Buffer.byteLength(JSON.stringify(reply))).toBeGreaterThan(4_000_000);
  expect(Buffer.byteLength(JSON.stringify(command))).toBeGreaterThan(4_000_000);

  await sendMessage(socket, reply);

  await sendMessage(socket, command);

  socket.end();

  await expect(received).resolves.toEqual([reply, command]);
});
