import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type ChangePlan } from '@nive/finance';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { reviewMcpChanges } from './bootstrap-mcp';
import { readPlanForApply, writeExportedPlan } from './exported-plan';
import * as privatePath from './private-path';

vi.mock('node:fs/promises', { spy: true });

const plan: ChangePlan = {
  requestId: crypto.randomUUID(),
  operations: [{ kind: 'add_account', account: { name: 'Synthetic account', currency: 'MXN', openingMinor: '0' } }],
};
const serialized = JSON.stringify(plan);
const signal = new AbortController().signal;
const client = {
  getClientCapabilities: () => ({ elicitation: { form: {} } }),
  elicitInput: vi.fn(),
};
let root: string;
let directory: string;

beforeEach(async () => {
  const temporary = await fs.mkdtemp(join(tmpdir(), 'nive-managed-export-'));

  root = temporary;
  directory = join(temporary, 'runtime');

  await fs.mkdir(directory);

  client.elicitInput.mockResolvedValue({ action: 'accept' });
});

afterEach(async () => {
  vi.restoreAllMocks();

  await fs.rm(root, { recursive: true, force: true });
});

it.each(['applied', 'already_applied'])(
  'removes matching managed plaintext after an inline %s result',
  async (status) => {
    const request = { requestId: 1, signal };
    const apply = vi.fn().mockResolvedValue({ status });
    const other = join(directory, 'other.json');
    const unmarked = join(directory, 'user-plan.json');
    const outside = join(root, 'outside.json');
    const linked = join(directory, `change-${crypto.randomUUID()}.json`);
    const unmarkedGeneratedName = join(directory, `change-${crypto.randomUUID()}.json`);

    const exported = await reviewMcpChanges({ plan, exportPlan: true }, client, directory, request, apply);

    expect(exported).toMatchObject({ status: 'exported' });
    expect(client.elicitInput).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();

    await Promise.all([
      writeExportedPlan(other, JSON.stringify({ ...plan, requestId: crypto.randomUUID() })),
      writeExportedPlan(outside, serialized),
      fs.writeFile(unmarked, serialized),
      fs.writeFile(unmarkedGeneratedName, serialized),
    ]);

    if (process.platform !== 'win32') {
      await fs.symlink(outside, linked);
    }

    client.elicitInput.mockResolvedValueOnce({ action: 'decline' });

    await expect(reviewMcpChanges({ plan }, client, directory, request, apply)).resolves.toEqual({ status: 'decline' });

    const afterDecline = await fs.readdir(directory);

    expect(afterDecline).toHaveLength(process.platform === 'win32' ? 4 : 5);

    await expect(reviewMcpChanges({ plan }, client, directory, request, apply)).resolves.toEqual({ status });

    const afterApply = await fs.readdir(directory);
    const outsideContents = await fs.readFile(outside, 'utf8');

    expect(afterApply.sort()).toEqual(
      [
        'other.json',
        'user-plan.json',
        unmarkedGeneratedName.slice(directory.length + 1),
        ...(process.platform === 'win32' ? [] : [linked.slice(directory.length + 1)]),
      ].sort(),
    );
    expect(outsideContents).toContain(plan.requestId);
  },
);

it.each([
  ['unreadable', 'EACCES'],
  ['locked', 'EBUSY'],
  ['removed after listing', 'ENOENT'],
])('skips an unrelated file that is %s while removing a matching export', async (_label, code) => {
  const matching = join(directory, 'matching.json');
  const unrelated = join(directory, 'unrelated.json');

  await writeExportedPlan(matching, serialized);

  await fs.writeFile(unrelated, 'Synthetic unrelated file');

  const unrelatedPath = await fs.realpath(unrelated);
  const { open } = await vi.importActual<typeof fs>('node:fs/promises');
  const openFile = vi.mocked(fs.open).mockImplementation((path, flags, mode) => {
    if (path === unrelatedPath) {
      return Promise.reject(Object.assign(new Error(), { code }));
    }

    return open(path, flags, mode);
  });

  try {
    const apply = vi.fn().mockResolvedValue({ status: 'applied' });

    await expect(reviewMcpChanges({ plan }, client, directory, { requestId: 1, signal }, apply)).resolves.toEqual({
      status: 'applied',
    });

    expect(openFile).toHaveBeenCalledWith(unrelatedPath, expect.any(Number));

    await expect(fs.readdir(directory)).resolves.toEqual(['unrelated.json']);
  } finally {
    openFile.mockRestore();
  }
});

it('preserves a replaced export and reports cleanup failure with the successful apply', async () => {
  const path = join(directory, 'managed.json');

  await writeExportedPlan(path, serialized);

  const lstat = fs.lstat;
  const replacement = 'Synthetic replacement';

  vi.mocked(fs.lstat).mockImplementationOnce(async (source) => {
    await fs.writeFile(source, replacement);

    // Use the original lstat for the safety check after changing the file.
    return lstat(source);
  });
  const apply = vi.fn().mockResolvedValue({ status: 'applied' });

  await expect(reviewMcpChanges({ plan }, client, directory, { requestId: 1, signal }, apply)).resolves.toEqual({
    status: 'applied',
    message: 'The plan was applied. Remove the exported plaintext file.',
  });

  await expect(fs.readFile(path, 'utf8')).resolves.toBe(replacement);
});

it.skipIf(process.platform === 'win32')('keeps a linked file and its target after applying the plan', async () => {
  const target = join(root, 'export.json');
  const linked = join(directory, 'linked.json');

  await writeExportedPlan(target, serialized);

  await fs.symlink(target, linked);

  const opened = await readPlanForApply(linked);

  expect(opened.value).toEqual(plan);

  await opened.complete('applied');

  const targetPath = await fs.realpath(target);

  await expect(fs.realpath(linked)).resolves.toBe(targetPath);
});

it.each(['failed', 'cancelled'])('removes an export when writing is %s', async (outcome) => {
  const controller = new AbortController();
  const realOpen = privatePath.openNewPrivateFile;
  const failure = new Error('Synthetic write failure');

  vi.spyOn(privatePath, 'openNewPrivateFile').mockImplementationOnce(async (path) => {
    const file = await realOpen(path);

    vi.spyOn(file, 'writeFile').mockImplementationOnce(async () => {
      await file.write('{"niveExportedPlan":1,"plan":');

      if (outcome === 'failed') {
        throw failure;
      }

      controller.abort(failure);
    });

    return file;
  });

  await expect(writeExportedPlan(join(directory, 'partial.json'), serialized, controller.signal)).rejects.toBe(failure);

  await expect(fs.readdir(directory)).resolves.toEqual([]);
});
