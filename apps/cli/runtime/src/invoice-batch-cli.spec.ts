import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { relative } from 'node:path';

import { movementId, request } from './finance-import.fixture';
import { runInvoiceBatchCommand } from './invoice-batch-cli';
import { expense, folio, invoiceVault, invoiceXml, writeInvoices } from './invoice-batch.fixture';

let root: string;

beforeEach(async () => {
  const directory = await mkdtemp(`${tmpdir()}/nive-sat-terminal-`);

  root = directory;
  vi.stubEnv('LC_ALL', 'en_US.UTF-8');
});

afterEach(async () => {
  vi.unstubAllEnvs();

  await rm(root, { recursive: true, force: true });
});

function terminalFixture(tty = true) {
  const { invoke, ledger, save, write } = invoiceVault();

  save(expense(ledger(), movementId, { note: 'Books' }));

  const stdout = vi.fn<(text: string) => void>();
  const stderr = vi.fn<(text: string) => void>();
  const terminal = {
    isTTY: tty,
    write: vi.fn<(line: string) => void>(),
    question: vi.fn<(prompt: string) => Promise<string>>(),
  };
  const run = (args: string[]) =>
    runInvoiceBatchCommand(['import', relative(process.cwd(), root), ...args], 'unused-vault', request.signal, {
      stdout,
      stderr,
      terminal,
      invoke,
    });

  return { stdout, stderr, terminal, run, invoke, ledger, save, write };
}

it('uses relative paths, collects explicit choices and prints one JSON result after the final approval', async () => {
  const fixture = terminalFixture();

  await writeInvoices(root, { 'books.xml': invoiceXml(folio(1)) });

  fixture.terminal.question
    .mockResolvedValueOnce('')
    .mockResolvedValueOnce('1')
    .mockImplementationOnce(async () => {
      expect(fixture.write).not.toHaveBeenCalled();

      return 'y';
    });

  await expect(fixture.run(['--json'])).resolves.toBe(0);

  expect(fixture.terminal.question.mock.calls).toEqual([
    ['Choose 1–2 or type q to cancel. '],
    ['Choose 1–2 or type q to cancel. '],
    ['Save the selected links? [y/N] '],
  ]);
  expect(fixture.terminal.write.mock.lastCall?.[0]).toContain(root);
  expect(fixture.terminal.write.mock.lastCall?.[0]).toContain('MXN · Expenses 7.25 · Income 0.00');
  expect(fixture.terminal.write.mock.lastCall?.[0]).toContain('→');
  expect(fixture.stderr).not.toHaveBeenCalled();
  expect(fixture.stdout).toHaveBeenCalledOnce();
  expect(JSON.parse(fixture.stdout.mock.calls[0][0])).toMatchObject({
    status: 'applied',
    linksSaved: 1,
    links: [{ folio: folio(1), movementId }],
  });
  expect(fixture.write).toHaveBeenCalledOnce();
});

it('distinguishes otherwise identical terminal choices with stable ordinals', async () => {
  const fixture = terminalFixture();

  fixture.save(expense(fixture.ledger(), folio(101), { note: 'Books' }));

  await writeInvoices(root, { 'books.xml': invoiceXml(folio(1)) });

  fixture.terminal.question.mockResolvedValueOnce('q');

  await expect(fixture.run([])).resolves.toBe(0);

  const options = fixture.terminal.write.mock.lastCall?.[0];

  expect(options).toContain('"Books" · Expense 1\n');
  expect(options).toContain('"Books" · Expense 2\n');
});

it('reviews Spanish copy and declines the batch without a write', async () => {
  vi.stubEnv('LC_ALL', 'es_MX.UTF-8');
  const fixture = terminalFixture();
  const before = fixture.ledger();

  await writeInvoices(root, { 'books.xml': invoiceXml(folio(1)) });

  fixture.terminal.question.mockResolvedValueOnce('1').mockResolvedValueOnce('');

  await expect(fixture.run([])).resolves.toBe(0);

  expect(fixture.terminal.question).toHaveBeenLastCalledWith('¿Guardar los vínculos elegidos? [s/N] ');
  expect(fixture.stdout).toHaveBeenCalledWith('Cancelaste la revisión.\n');
  expect(fixture.write).not.toHaveBeenCalled();
  expect(fixture.ledger()).toEqual(before);
});

it('requires an interactive terminal even for JSON', async () => {
  const fixture = terminalFixture(false);

  await expect(fixture.run(['--json'])).resolves.toBe(1);

  expect(JSON.parse(fixture.stdout.mock.calls[0][0])).toMatchObject({ status: 'error', error: 'terminal_required' });
  expect(fixture.invoke).not.toHaveBeenCalled();
});
