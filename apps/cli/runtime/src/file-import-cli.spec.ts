import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

import { maxImportFileBytes } from '@nive/finance';

import { readPlanForApply } from './exported-plan';
import { runFileImportCommand } from './file-import-cli';
import { readFinancePlan } from './finance-cli';
import { financeErrors } from './finance-errors';
import { accountId, importFixture, request, requestId } from './finance-import.fixture';
import { runInvoiceBatchCommand } from './invoice-batch-cli';
import { runOwnerRfcCommand } from './owner-rfc-cli';
import { ReportedBatchNotice } from './vault-socket';

const mapping = { date: 0, dateFormat: 'yyyy-mm-dd', amount: 1, fixedCurrency: 'MXN', note: 2, reference: 3 };
const sampleCsv = 'Date;Amount;Note;Reference\n2026-11-04;-24.50;Demo\u202e books;BOOK-1';
const docsFixtures = new URL('../../../../docs/fixtures/personal-import/', import.meta.url);
const runBundled = promisify(execFile);
let root: string;
let csv: string;
let columns: string;

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-file-terminal-'));

  root = directory;
  csv = join(root, 'statement.csv');
  columns = join(root, 'mapping.json');
  vi.stubEnv('LC_ALL', 'en_US.UTF-8');

  await Promise.all([writeFile(csv, sampleCsv), writeFile(columns, JSON.stringify(mapping))]);
});

afterEach(async () => {
  vi.unstubAllEnvs();

  await rm(root, { recursive: true, force: true });
});

function cliFixture(isTTY = true) {
  const { invoke, write, ledger, restart } = importFixture();
  const terminal = {
    isTTY,
    write: vi.fn<(line: string) => void>(),
    question: vi.fn<(prompt: string) => Promise<string>>(),
  };
  const stdout = vi.fn<(line: string) => void>();
  const stderr = vi.fn<(line: string) => void>();
  const io = { terminal, stdout, stderr, invoke };
  const run = async (
    args: string[],
    { command = runFileImportCommand, code = 0 }: { command?: typeof runFileImportCommand; code?: number } = {},
  ) => {
    stdout.mockClear();
    stderr.mockClear();

    await expect(command([...args, '--json'], root, request.signal, io)).resolves.toBe(code);

    expect(stdout).toHaveBeenCalledOnce();
    expect(stderr).not.toHaveBeenCalled();

    return JSON.parse(stdout.mock.calls[0][0]) as Record<string, unknown>;
  };

  return { io, run, terminal, stdout, invoke, write, ledger, restart };
}

function statementArgs() {
  return ['--file', relative(process.cwd(), csv), '--delimiter', ';', '--mapping', columns];
}

it('previews CSV without a TTY and escapes file text in both output modes', async () => {
  const { run, stdout, io, invoke, terminal } = cliFixture(false);
  const args = ['preview', relative(process.cwd(), csv), '--delimiter', ';'];

  await expect(run(args)).resolves.toMatchObject({
    format: 'csv',
    tables: [{ delimiter: ';', headers: ['Date', 'Amount', 'Note', 'Reference'], rows: [{ row: 2 }] }],
  });

  expect(stdout.mock.calls[0][0]).not.toContain('\u202e');

  await expect(runFileImportCommand(args, root, request.signal, io)).resolves.toBe(0);

  expect(stdout.mock.lastCall?.[0]).toContain('Columns · 0 "Date" · 1 "Amount"');
  expect(stdout.mock.lastCall?.[0]).toContain('Demo\\u202e books');
  expect(invoke).not.toHaveBeenCalled();
  expect(terminal.question).not.toHaveBeenCalled();
});

it('declines and approves a CSV import to an existing account, then recognizes the original rows', async () => {
  const { run, terminal, ledger, write, restart } = cliFixture();
  const args = [...statementArgs(), '--account', accountId];
  const before = ledger();

  terminal.question.mockResolvedValueOnce('n').mockResolvedValueOnce('y');

  await expect(run(args)).resolves.toEqual({ status: 'declined' });

  expect(write).not.toHaveBeenCalled();
  expect(ledger()).toEqual(before);

  await expect(run(args)).resolves.toEqual({ status: 'applied' });

  expect(ledger().movements).toMatchObject([
    {
      movement: { accountId, amountMinor: '2450', kind: 'expense', date: '2026-11-04' },
      sources: [{ format: 'csv', row: 2, reference: 'BOOK-1' }],
    },
  ]);
  expect(terminal.write.mock.calls.flat().join('')).toContain('Demo\\u202e books');
  expect(write).toHaveBeenCalledOnce();

  const saved = ledger();

  restart();

  await expect(run(args)).resolves.toEqual({ status: 'already_applied' });

  expect(terminal.question).toHaveBeenCalledTimes(2);
  expect(ledger()).toEqual(saved);
});

it('previews an XLSX sheet and imports it into a new account with an opening amount', async () => {
  const { run, terminal, ledger } = cliFixture();
  const path = join(root, 'register.xlsx');

  await copyFile(new URL('register.xlsx', docsFixtures), path);

  await writeFile(columns, JSON.stringify({ ...mapping, kind: 1, amount: 2, note: 4, reference: 5 }));

  await expect(run(['preview', path])).resolves.toMatchObject({
    format: 'xlsx',
    tables: [{ sheet: 'November', headers: ['date', 'kind', 'amount', 'currency', 'note', 'reference'] }],
  });

  const args = [
    '--file',
    path,
    '--mapping',
    columns,
    '--new-account',
    'Demo checking',
    '--currency',
    'MXN',
    '--opening-minor',
    '702',
  ];

  await expect(run([...args, '--sheet', 'Missing'], { code: 1 })).resolves.toMatchObject({
    error: 'file_sheet_required',
  });

  terminal.question.mockResolvedValueOnce('y');

  await expect(run([...args, '--sheet', 'November'])).resolves.toEqual({ status: 'applied' });

  const saved = ledger().accounts[1];

  expect(saved).toMatchObject({ name: 'Demo checking', currency: 'MXN', openingMinor: '702' });
  expect(ledger().movements).toMatchObject([
    {
      movement: { accountId: saved.id, amountMinor: '1200' },
      sources: [{ format: 'xlsx', sheet: 'November', row: 2 }],
    },
  ]);
});

it('validates the mapping and reports per-file flag conflicts before opening a plan review', async () => {
  const { run, terminal, invoke, stdout } = cliFixture();
  const destination = ['--account', accountId];
  const args = [...statementArgs(), ...destination];

  await expect(run(['--file', csv, ...destination], { code: 1 })).resolves.toMatchObject({
    error: 'file_mapping_invalid',
  });

  await expect(run([...args, '--file', 'other.csv'], { code: 1 })).resolves.toMatchObject({
    error: 'file_options_require_one',
    message: expect.stringContaining('one --file at a time'),
  });

  await expect(run([...args, '--batch', 'batch.json'], { code: 1 })).resolves.toMatchObject({
    error: 'file_batch_conflict',
  });

  await expect(run([...args, '--new-account', 'Demo checking'], { code: 1 })).resolves.toMatchObject({
    error: 'file_account_option',
  });

  await writeFile(columns, '{');

  await expect(run(args, { code: 1 })).resolves.toMatchObject({ error: 'file_mapping_invalid' });

  await writeFile(columns, JSON.stringify({ ...mapping, amount: 'invalid' }));

  await expect(run(args, { code: 1 })).resolves.toMatchObject({
    error: 'invalid_input',
    field: 'files.0.mapping.amount',
  });

  await writeFile(columns, JSON.stringify({ ...mapping, amount: 9 }));

  await expect(run(args, { code: 1 })).resolves.toMatchObject({ error: 'file_mapping_invalid' });

  await truncate(csv, maxImportFileBytes + 1);

  await expect(run(args, { code: 1 })).resolves.toMatchObject({ error: 'file_read_invalid' });

  expect(stdout.mock.calls[0][0]).not.toContain(csv);
  expect(invoke).not.toHaveBeenCalled();
  expect(terminal.question).not.toHaveBeenCalled();
});

it('requires a TTY to save and exports a readable, owner-only plan without writing the ledger', async () => {
  const { run, invoke, write, terminal } = cliFixture(false);
  const args = [...statementArgs(), '--account', accountId];
  const path = join(root, 'review.json');

  await expect(run(args, { code: 1 })).resolves.toMatchObject({ error: 'terminal_required' });

  expect(invoke).not.toHaveBeenCalled();

  await expect(run([...args, '--plan-out', path])).resolves.toMatchObject({ status: 'exported', path });

  const info = await stat(path);

  expect(info.mode & 0o077).toBe(0);

  const exported = await readPlanForApply(path);

  expect(readFinancePlan(exported.value)).toMatchObject({
    batch: { groups: [{ account: { id: accountId }, rows: [{ amountMinor: '2450' }] }] },
  });
  expect(invoke.mock.calls[0][1]).toMatchObject({ kind: 'prepare-import', readOnly: true });
  expect(write).not.toHaveBeenCalled();
  expect(terminal.question).not.toHaveBeenCalled();

  await expect(run([...args, '--plan-out', path], { code: 1 })).resolves.toMatchObject({ error: 'plan_export_failed' });

  const unchanged = await readPlanForApply(path);

  expect(unchanged.value).toEqual(exported.value);
});

it('reviews a long statement by part and resumes after declining the second part', async () => {
  const { run, terminal, ledger, write, restart } = cliFixture();
  const lines = Array.from({ length: 2_001 }, (_, index) => `2026-11-04;-24.50;Demo books;BOOK-${index}`);
  const args = [...statementArgs(), '--account', accountId];

  await writeFile(csv, ['Date;Amount;Note;Reference', ...lines].join('\n'));

  terminal.question.mockResolvedValueOnce('n').mockResolvedValueOnce('y').mockResolvedValueOnce('n');

  await expect(run(args)).resolves.toMatchObject({ status: 'declined', completedParts: 1, totalParts: 2 });

  expect(ledger().movements).toHaveLength(2_000);
  expect(write).toHaveBeenCalledOnce();

  const path = join(root, 'next-part.json');

  await expect(run([...args, '--plan-out', path])).resolves.toMatchObject({
    status: 'exported',
    completedParts: 1,
    totalParts: 2,
  });

  const exportedFile = await readPlanForApply(path);
  const exported = readFinancePlan(exportedFile.value);

  expect(exported).toMatchObject({ batch: { groups: [{ rows: [expect.objectContaining({ amountMinor: '2450' })] }] } });
  expect(write).toHaveBeenCalledOnce();

  restart();
  terminal.write.mockClear();
  terminal.question.mockClear().mockResolvedValueOnce('y');

  await expect(run(args)).resolves.toMatchObject({
    status: 'applied',
    completedParts: 2,
    totalParts: 2,
    reviewedRows: 1,
    alreadyImportedRows: 2_000,
  });

  expect(terminal.write.mock.calls.flat().join('')).toContain('Review statement part 2 of 2');
  expect(terminal.question).toHaveBeenCalledExactlyOnceWith('Apply this plan? [y/N] ');
  expect(ledger().movements).toHaveLength(2_001);

  await expect(run(args)).resolves.toMatchObject({ status: 'already_applied', alreadyImportedRows: 2_001 });

  expect(write).toHaveBeenCalledTimes(2);
}, 15_000);

it('prints an already reported batch notice once and keeps the multipart JSON result', async () => {
  const { io, invoke, terminal, stdout } = cliFixture();
  const lines = Array.from({ length: 2_001 }, (_, index) => `2026-11-04;-24.50;Demo books;BOOK-${index}`);
  const args = [...statementArgs(), '--account', accountId];
  const code = 'sync_batch_discarded';
  const message = financeErrors.get(code);
  const apply = invoke.getMockImplementation()!;

  await writeFile(csv, ['Date;Amount;Note;Reference', ...lines].join('\n'));

  terminal.question.mockResolvedValueOnce('n').mockResolvedValueOnce('y');
  invoke.mockImplementation(async (...call) => {
    const [, command] = call;

    if (command.kind === 'prepare-import' && command.batch.groups[0].rows.length === 1) {
      io.stderr(`${message}\n`);

      throw new ReportedBatchNotice(code);
    }

    return apply(...call);
  });

  await expect(runFileImportCommand(args, root, request.signal, io)).resolves.toBe(1);

  expect(io.stderr).toHaveBeenCalledExactlyOnceWith(`${message}\n`);
  expect(stdout).not.toHaveBeenCalled();

  await expect(runFileImportCommand([...args, '--json'], root, request.signal, io)).resolves.toBe(1);

  expect(stdout).toHaveBeenCalledOnce();
  expect(JSON.parse(stdout.mock.calls[0][0])).toEqual({
    status: 'error',
    error: code,
    message,
    totalParts: 2,
    completedParts: 1,
    reviewedRows: 0,
    alreadyImportedRows: 2_000,
  });
}, 15_000);

it('previews and imports two CFDI XML files using the saved RFC', async () => {
  const { run, terminal, ledger, invoke } = cliFixture();
  const original = new URL('invoice.xml', docsFixtures);
  const first = join(root, 'first.xml');
  const second = join(root, 'second.xml');
  const xml = await readFile(original, 'utf8');

  await Promise.all([
    writeFile(first, xml),
    writeFile(second, xml.replace('c8bbb4a2-9845-4312-8e0f-65de26a10400', requestId)),
  ]);

  await expect(run(['preview', first])).resolves.toEqual({ format: 'cfdi', rowCount: 1, skipped: 0 });

  terminal.question.mockResolvedValueOnce('y');

  await expect(run(['AAA010101AAA'], { command: runOwnerRfcCommand })).resolves.toMatchObject({ status: 'applied' });

  terminal.question.mockResolvedValueOnce('1').mockResolvedValueOnce('1').mockResolvedValueOnce('y');

  await expect(run(['--file', first, '--file', second, '--account', accountId])).resolves.toEqual({
    status: 'applied',
  });

  expect(invoke.mock.calls.find(([, command]) => command.kind === 'prepare-import')?.[1]).toMatchObject({
    expectedOwnerRfc: 'AAA010101AAA',
    readOnly: true,
  });
  expect(ledger().pendingCfdi).toHaveLength(2);
});

it('shows, saves, declines and clears the RFC with the existing change-plan review', async () => {
  const { run, terminal, ledger, write, invoke } = cliFixture();
  const command = runOwnerRfcCommand;
  const rfc = 'ZZZ010101Z90';
  const read = () => run([], { command });

  await expect(read()).resolves.toEqual({ status: 'import_profile', ownerRfc: null });

  await expect(run(['malformed-rfc'], { command, code: 1 })).resolves.toMatchObject({
    status: 'error',
    error: 'invalid_input',
    field: 'rfc',
  });

  await expect(run([rfc, '--clear'], { command, code: 1 })).resolves.toMatchObject({ error: 'invalid_input' });

  expect(terminal.question).not.toHaveBeenCalled();

  await expect(run([rfc.toLowerCase()], { command })).resolves.toEqual({ status: 'declined' });

  expect(write).not.toHaveBeenCalled();

  terminal.question.mockResolvedValueOnce('y').mockResolvedValueOnce('n').mockResolvedValueOnce('y');

  await expect(run([rfc.toLowerCase()], { command })).resolves.toMatchObject({ status: 'applied' });

  await expect(read()).resolves.toEqual({ status: 'import_profile', ownerRfc: rfc });

  expect(terminal.write.mock.calls.flat().join('')).toContain(rfc);

  terminal.write.mockClear();

  await expect(run(['--clear'], { command })).resolves.toEqual({ status: 'declined' });

  const clearReview = terminal.write.mock.calls.flat().join('');

  expect(clearReview).toContain('Clear your saved RFC.');
  expect(clearReview).not.toMatch(/Save your RFC|\{"rfc":null\}/);
  expect(ledger().ownerRfc).toBe(rfc);

  await expect(run(['--clear'], { command })).resolves.toMatchObject({ status: 'applied' });

  await expect(read()).resolves.toEqual({ status: 'import_profile', ownerRfc: null });

  expect(invoke.mock.calls.filter(([, input]) => input.kind === 'apply-plan')).toHaveLength(2);
});

it('keeps RFC reads available without a TTY and directs SAT users to save their RFC', async () => {
  const { run } = cliFixture(false);

  await expect(run([], { command: runOwnerRfcCommand })).resolves.toEqual({ status: 'import_profile', ownerRfc: null });

  await expect(run(['--clear'], { command: runOwnerRfcCommand, code: 1 })).resolves.toMatchObject({
    error: 'terminal_required',
  });

  const interactive = cliFixture();
  const invoice = join(root, 'invoice.xml');

  await copyFile(new URL('invoice.xml', docsFixtures), invoice);

  await expect(interactive.run(['import', root], { command: runInvoiceBatchCommand, code: 1 })).resolves.toMatchObject({
    error: 'sat_owner_rfc_required',
    message: expect.stringContaining('nive sat rfc <RFC>'),
  });
});

it('routes relative file previews and preserves the structured batch entry point in the bundled CLI', async () => {
  const cli = resolve(import.meta.dirname, '../../../../dist/apps/cli/runtime/cli.mjs');
  const { FORCE_COLOR: _forceColor, ...env } = process.env;
  const run = (...args: string[]) =>
    runBundled(process.execPath, [cli, ...args], {
      cwd: root,
      env: { ...env, NIVE_RUNTIME_DIR: join(root, 'runtime') },
    });

  const preview = await run('import', 'preview', 'statement.csv', '--delimiter', ';', '--json');

  expect(JSON.parse(preview.stdout)).toMatchObject({ format: 'csv' });
  expect(preview.stderr).toBe('');

  let failure: unknown;

  try {
    await run('import', '--batch', 'batch.json', '--json');
  } catch (error) {
    failure = error;
  }

  expect(failure).toMatchObject({
    code: 1,
    stdout: `${JSON.stringify({
      status: 'error',
      error: 'terminal_required',
      message: 'Approval requires an interactive terminal.',
    })}\n`,
    stderr: '',
  });

  const help = await run('--help');

  expect(help.stdout).toContain('nive sat rfc [<RFC> | --clear] [--json]');
});
