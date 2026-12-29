import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { createHouseholdLedger, householdBlockEntryLimit, type HouseholdLedger } from '@nive/household';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';

import { parseHouseholdArgs, runHouseholdLedgerCommand } from './household-cli';
import { householdFailure } from './finance-errors';
import { runHouseholdImport } from './household-import';
import { householdBatch, householdImportByteLimit, type HouseholdImportRow } from './household-protocol';
import { runtimeCommandName } from './runtime-telemetry';
import { reviewHouseholdInTerminal } from './terminal';
import { VaultAgent } from './vault-agent';
import type { Approve, HouseholdLedgerCommand } from './vault-protocol';
import { callVault, startVaultSocket } from './vault-socket';

const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
const former = { id: crypto.randomUUID(), name: 'Synthetic former participant' };
const scopeId = crypto.randomUUID();
const signal = new AbortController().signal;
const expense = (): Extract<HouseholdImportRow, { kind: 'add-expense' }> => ({
  currency: 'MXN',
  kind: 'add-expense',
  value: {
    id: crypto.randomUUID(),
    date: '2024-01-15',
    amountMinor: '100',
    payerId: owner.id,
    description: 'Synthetic books',
  },
});
const contribution = (): HouseholdImportRow => ({
  currency: 'MXN',
  kind: 'add-contribution',
  value: { id: crypto.randomUUID(), date: '2024-02-16', amountMinor: '2150', memberId: owner.id },
});
const file = (...rows: HouseholdImportRow[]) => ({ scopeId, rows });

function snapshot(version: 2 | 3 = 3) {
  const ledger: HouseholdLedger = { ...createHouseholdLedger('MXN', owner, 'Synthetic Household'), version };

  return {
    scopeId,
    tenantId: crypto.randomUUID(),
    revision: 1,
    epoch: 1,
    generation: 1,
    blocksEnabled: true as const,
    ledger,
    active: new Set([owner.id]),
    save: vi.fn<(value: HouseholdLedger) => Promise<void>>().mockResolvedValue(undefined),
  };
}

let directory: string;
let path: string;

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), 'nive-household-import-'));

  directory = root;
  path = join(directory, 'entries.json');
});

afterEach(async () => {
  vi.restoreAllMocks();

  await rm(directory, { recursive: true, force: true });
});

it('checks file shape, scope, row count, row fields and byte size before dispatch', async () => {
  const args = ['import', '--file', path];
  const row = expense();

  await writeFile(path, JSON.stringify(file(row)));

  await expect(parseHouseholdArgs(args)).resolves.toMatchObject({
    command: { scopeId, command: { kind: 'household-import', ...file(row) } },
  });

  await expect(parseHouseholdArgs([...args, '--scope', crypto.randomUUID()])).rejects.toThrow('household_import_scope');

  await expect(parseHouseholdArgs([...args, '--approve'])).rejects.toMatchObject({ field: 'arguments' });

  await writeFile(
    path,
    JSON.stringify({ scopeId, rows: Array.from({ length: householdBlockEntryLimit + 1 }, expense) }),
  );

  await expect(parseHouseholdArgs(args)).rejects.toThrow('household_import_format');

  await writeFile(
    path,
    JSON.stringify({
      scopeId,
      rows: [
        row,
        { ...row, value: { ...row.value, amountMinor: 100 } },
        { kind: 'void-expense', id: row.value.id },
        { ...row, value: { ...row.value, id: undefined } },
        { ...row, value: { ...row.value, date: '2024-02-30' } },
      ],
    }),
  );

  await expect(parseHouseholdArgs(args)).rejects.toMatchObject({
    issues: [2, 3, 4, 5].map((number) => ({ row: number, reason: 'invalid_row' })),
  });

  await truncate(path, householdImportByteLimit + 1);

  await expect(parseHouseholdArgs(args)).rejects.toThrow('household_import_file');
});

it('lists semantic row errors in order, with no approval or write', async () => {
  const current = snapshot();
  const row = expense();
  const approve = vi.fn();

  current.ledger.members.push(former);

  await expect(
    runHouseholdImport(
      file(
        { ...row, currency: 'USD' },
        { ...row, value: { ...row.value, payerId: crypto.randomUUID() } },
        { ...row, value: { ...row.value, payerId: former.id } },
        row,
        { ...row, value: { ...row.value, description: 'Synthetic changed' } },
        {
          ...contribution(),
          value: { id: row.value.id, amountMinor: '1', date: '2024-02-02', memberId: owner.id },
          kind: 'add-contribution',
        },
      ),
      async () => current,
      signal,
      approve,
    ),
  ).rejects.toMatchObject({
    issues: [
      { row: 1, reason: 'currency_mismatch' },
      { row: 2, reason: 'participant_unavailable' },
      { row: 3, reason: 'participant_unavailable' },
      { row: 5, reason: 'entry_conflict' },
      { row: 6, reason: 'entry_conflict' },
    ],
  });

  expect(approve).not.toHaveBeenCalled();
  expect(current.save).not.toHaveBeenCalled();
});

it('shows the rows before importing a shared account label and counts identical UUIDs as skips', async () => {
  const current = snapshot();
  const first = expense();

  first.value.account = 'Card';
  const second = contribution();
  const output: string[] = [];
  const question = vi.fn().mockResolvedValueOnce('').mockResolvedValueOnce('y');

  await expect(
    runHouseholdImport(
      file(first, first, second, second, second, second),
      async () => current,
      signal,
      (digest, _signal, review) =>
        reviewHouseholdInTerminal(review!, digest, {
          isTTY: true,
          rows: 9,
          question,
          write: (text) => output.push(text),
        }),
    ),
  ).resolves.toEqual({ status: 'imported', data: { added: 2, skipped: 4 } });

  expect(question.mock.calls).toEqual([['Press Enter to continue or type q to cancel. '], ['Apply this plan? [y/N] ']]);
  expect(output.join('')).toContain('Synthetic Household');
  expect(output.join('')).toContain('2024-01 · 1 expenses · 0 contributions');
  expect(output.join('')).toContain('Spent MXN 1.00 · Contributed MXN 21.50');
  expect(output.join('')).toContain('Row 6 · Skip');
  expect(output.join('')).toContain(first.value.description);
  expect(output.join('')).toContain('Account label visible to Household members: Card');
  expect(current.save).toHaveBeenCalledOnce();
});

it.each([
  { details: 'y', confirm: 'y', status: 'imported' },
  { details: 'n', confirm: 'y', status: 'imported' },
  { details: 'n', confirm: '', status: 'declined' },
])(
  'requires separate approval for a long import with details=$details and confirmation=$confirm',
  async ({ details, confirm, status }) => {
    const current = snapshot();
    const first = expense();
    const output: string[] = [];
    const prompts: string[] = [];
    const question = async (prompt: string) => {
      prompts.push(prompt);

      if (prompts.length === 1) {
        const summary = output.join('');

        expect(summary).toContain(scopeId);
        expect(summary).toContain('Synthetic Household');
        expect(summary).toContain('Add 1 expenses · 1 contributions · Skip 4');
        expect(summary).toContain('2024-02 · 0 expenses · 1 contributions');
        expect(summary).toContain('Spent MXN 1.00 · Contributed MXN 21.50');
        expect(summary).toContain(owner.name);
        expect(summary).not.toContain('Row 1');

        return details;
      }

      return prompt.startsWith('Apply') ? confirm : '';
    };

    await expect(
      runHouseholdImport(
        file(first, first, first, first, first, contribution()),
        async () => current,
        signal,
        (digest, _signal, review) =>
          reviewHouseholdInTerminal(review!, digest, {
            isTTY: true,
            rows: 9,
            question,
            write: (line) => output.push(line),
          }),
      ),
    ).resolves.toMatchObject({ status });

    expect(prompts[0]).toBe('See all 6 rows? [y/N] ');
    expect(prompts.at(-1)).toBe('Apply this plan? [y/N] ');

    if (details === 'y') {
      expect(prompts).toContain('Press Enter to continue or type q to cancel. ');
      expect(output.join('')).toContain('Row 6 · Add');
    } else {
      expect(output.join('')).toContain('6 rows were omitted from the display.');
      expect(output.join('')).not.toContain('Row 1');
      expect(prompts).toHaveLength(2);
    }

    expect(current.save).toHaveBeenCalledTimes(status === 'imported' ? 1 : 0);
  },
);

it('counts only additions toward the separate v2 limits and preserves the format', async () => {
  const current = snapshot(2);

  current.ledger.expenses = Array.from({ length: 399 }, () => expense().value);
  const last = expense();
  const approve = vi.fn(async (digest: string) => digest);
  const load = async () => current;

  await expect(runHouseholdImport(file(last, expense()), load, signal, approve)).rejects.toMatchObject({
    capacity: [{ kind: 'expense', remaining: 1 }],
  });

  expect(approve).not.toHaveBeenCalled();

  await expect(runHouseholdImport(file(last, last, contribution()), load, signal, approve)).resolves.toMatchObject({
    data: { added: 2, skipped: 1 },
  });

  const [saved] = current.save.mock.calls[0];

  expect(saved.version).toBe(2);
  expect(saved.expenses).toHaveLength(400);
  expect(saved.contributions).toHaveLength(1);

  const replay = { ...current, ledger: saved };

  await expect(runHouseholdImport(file(last, last), async () => replay, signal, approve)).resolves.toMatchObject({
    data: { added: 0, skipped: 2 },
  });

  expect(current.save).toHaveBeenCalledOnce();
  expect(approve).toHaveBeenCalledOnce();

  await expect(
    runHouseholdImport(
      file({ ...last, value: { ...last.value, amountMinor: '200' } }),
      async () => replay,
      signal,
      approve,
    ),
  ).rejects.toMatchObject({ issues: [{ row: 1, reason: 'entry_conflict' }] });
});

it.each(['revision', 'epoch', 'generation'] as const)('reviews again when the %s changes', async (field) => {
  const current = snapshot();
  const fresh = { ...current, [field]: current[field] + 1 };
  const load = vi.fn(async () => fresh).mockResolvedValueOnce(current);
  const digests: string[] = [];

  await expect(
    runHouseholdImport(file(expense()), load, signal, async (digest, _signal, review) => {
      expect(current.save).not.toHaveBeenCalled();

      if (digests.length) {
        expect(review?.summaryLines?.[0]).toContain('Household changed');
      }

      digests.push(digest);

      return digest;
    }),
  ).resolves.toMatchObject({ status: 'imported' });

  expect(digests).toHaveLength(2);
  expect(new Set(digests).size).toBe(2);
  expect(current.save).toHaveBeenCalledOnce();
});

it('declines when the terminal prompt is rejected and refuses without a tty', async () => {
  const current = snapshot();
  const output = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const finish = vi.fn();
  const original = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');

  Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });

  try {
    await expect(runHouseholdLedgerCommand(['import', '--file', path], directory, signal, finish)).resolves.toBe(1);

    expect(output.mock.calls[0][0]).toContain('terminal_required');
    expect(finish).toHaveBeenCalledWith('error');
  } finally {
    if (original) {
      Object.defineProperty(process.stdin, 'isTTY', original);
    } else {
      Reflect.deleteProperty(process.stdin, 'isTTY');
    }
  }

  await expect(
    runHouseholdImport(
      file(expense()),
      async () => current,
      signal,
      (digest, _signal, review) =>
        reviewHouseholdInTerminal(review!, digest, {
          isTTY: true,
          question: vi.fn().mockResolvedValue('n'),
          write: vi.fn(),
        }),
    ),
  ).resolves.toEqual({ status: 'declined' });

  expect(current.save).not.toHaveBeenCalled();
  expect(runtimeCommandName(['household', 'import', '--file', path])).toBeUndefined();
  expect(
    householdBatch.safeParse(
      Array.from({ length: 21 }, () => {
        const { currency: _currency, ...row } = expense();

        return row;
      }),
    ).success,
  ).toBe(false);
});

const connectionIdleMs = 500;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, failed) => {
    resolve = done;
    reject = failed;
  });

  return { promise, resolve, reject };
}

async function openReviewSocket(idleMs = connectionIdleMs) {
  const current = snapshot();
  const ended = deferred<void>();
  const regularReviewAborted = deferred<void>();
  const importCommand = {
    kind: 'household',
    scopeId,
    command: { kind: 'household-import', ...file(expense()) },
  } as const;

  // Supply a synthetic ledger while exercising the real agent reservation, lock and IPC.
  const agent = VaultAgent.prototype as unknown as {
    runHouseholdLedger: (command: HouseholdLedgerCommand, lifetime: AbortSignal, approve: Approve) => Promise<object>;
  };

  vi.spyOn(agent, 'runHouseholdLedger').mockImplementation(async (command, lifetime, approve) => {
    if (command.kind === 'household-import') {
      try {
        const result = await runHouseholdImport(command, async () => current, lifetime, approve);

        return result;
      } finally {
        ended.resolve();
      }
    }

    lifetime.addEventListener('abort', () => regularReviewAborted.resolve(), { once: true });

    await approve('a'.repeat(64), lifetime, { scopeId, revision: 1, lines: ['Synthetic edit'] });

    return { status: 'applied' };
  });

  const stop = await startVaultSocket(directory, 'http://localhost:8080', undefined, idleMs);

  onTestFinished(stop);

  return { current, ended, regularReviewAborted, importCommand, stop };
}

it('sends a full-width import and review over chunked IPC', async () => {
  const description = '\u0001'.repeat(140);
  const rows = Array.from({ length: householdBlockEntryLimit }, () => {
    const row = expense();

    return { ...row, value: { ...row.value, description } };
  });

  await writeFile(path, JSON.stringify({ scopeId, rows }));

  const { command } = await parseHouseholdArgs(['import', '--file', path]);
  const { current, stop } = await openReviewSocket(30_000);
  const approve = vi.fn<NonNullable<Parameters<typeof callVault>[3]>>(async (notice) => {
    expect(current.save).not.toHaveBeenCalled();
    expect(notice).toHaveProperty('householdReview.lines.length', rows.length);

    return 'approvalDigest' in notice ? notice.approvalDigest : undefined;
  });

  try {
    await expect(callVault(directory, command, signal, approve)).resolves.toMatchObject({
      status: 'imported',
      data: {
        added: rows.length,
        skipped: 0,
        capacity: [{ kind: 'combined', used: rows.length, limit: rows.length, remaining: 0 }],
      },
    });

    expect(approve).toHaveBeenCalledOnce();
    expect(current.save).toHaveBeenCalledOnce();
  } finally {
    stop();
  }
}, 30_000);

it('keeps the import review open past the normal connection timeout', async () => {
  const { current, importCommand, stop } = await openReviewSocket();
  const request = callVault(directory, importCommand, signal, async (notice, reviewSignal) => {
    await setTimeout(connectionIdleMs * 2, undefined, { signal: reviewSignal });

    return 'approvalDigest' in notice ? notice.approvalDigest : undefined;
  });

  try {
    await expect(request).resolves.toMatchObject({ status: 'imported' });

    expect(current.save).toHaveBeenCalledOnce();
  } finally {
    stop();
  }
});

it('restores the connection timeout after the import approval', async () => {
  const { current, ended, importCommand, stop } = await openReviewSocket();
  const finishSave = deferred<void>();

  current.save.mockImplementation(async () => finishSave.promise);
  const request = callVault(directory, importCommand, signal, async (notice) =>
    'approvalDigest' in notice ? notice.approvalDigest : undefined,
  );

  try {
    await expect(request).rejects.toThrow('unavailable');

    expect(current.save).toHaveBeenCalledOnce();
  } finally {
    finishSave.resolve();
    stop();

    await ended.promise;
  }
});

it('interrupts the open prompt when the Household locks and saves nothing', async () => {
  const { current, ended, importCommand, stop } = await openReviewSocket();
  const ready = deferred<void>();
  const promptClosed = deferred<void>();
  const request = callVault(directory, importCommand, signal, async (_notice, reviewSignal) => {
    const prompt = new Promise<never>((_resolve, reject) => {
      reviewSignal.addEventListener(
        'abort',
        () => {
          promptClosed.resolve();
          reject(reviewSignal.reason);
        },
        { once: true },
      );
    });

    ready.resolve();

    return prompt;
  });
  const outcome = expect(request).rejects.toThrow('household_import_locked');

  try {
    await ready.promise;

    await expect(
      callVault(directory, { kind: 'household', scopeId, command: { kind: 'lock' } }, signal),
    ).resolves.toEqual({ status: 'locked' });

    await outcome;

    await promptClosed.promise;

    await ended.promise;

    expect(householdFailure(new Error('household_import_locked')).message).toContain(
      'unlock it and run the same command again',
    );
    expect(current.save).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it('releases the import operation when the terminal closes', async () => {
  const { current, ended, importCommand, stop } = await openReviewSocket();
  const ready = deferred<void>();
  const prompt = deferred<string>();
  const request = callVault(directory, importCommand, signal, async () => {
    ready.resolve();

    return prompt.promise;
  });
  const outcome = expect(request).rejects.toThrow('synthetic_terminal_closed');

  try {
    await ready.promise;

    prompt.reject(new Error('synthetic_terminal_closed'));

    await outcome;

    await ended.promise;

    expect(current.save).not.toHaveBeenCalled();

    await expect(callVault(directory, importCommand, signal, async () => undefined)).resolves.toEqual({
      status: 'declined',
    });
  } finally {
    stop();
  }
});

it('keeps the normal idle timeout for an ordinary Household review', async () => {
  const { regularReviewAborted, stop } = await openReviewSocket();
  const answer = deferred<string>();
  const request = callVault(
    directory,
    {
      kind: 'household',
      scopeId,
      command: { kind: 'household-write', operations: [{ kind: 'void-expense', id: expense().value.id }] },
    },
    signal,
    async () => answer.promise,
  );
  const outcome = expect(request).rejects.toThrow('unavailable');

  try {
    await regularReviewAborted.promise;

    answer.resolve('a'.repeat(64));

    await outcome;
  } finally {
    stop();
  }
});
