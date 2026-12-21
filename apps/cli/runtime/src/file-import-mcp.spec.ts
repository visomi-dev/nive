import { createHash } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { accountId, importFixture, request, requestId } from './finance-import.fixture';
import { importMcpFiles, previewMcpFile } from './file-import-mcp';
import { McpSession } from './mcp-session';

const mapping = { date: 0, dateFormat: 'dd/mm/yyyy', amount: 1, fixedCurrency: 'MXN', decimal: ',', note: 2 };

it('previews untrusted cells, reviews file-derived values, and writes only after approval', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-file-import-'));
  const path = join(directory, 'synthetic.csv');
  const original = '\uFEFFFecha;Monto;Concepto\r\n29/11/2026;-123,45;Synthetic books';
  const session = new McpSession();
  const { client, invoke, ledger, write } = importFixture();

  try {
    await writeFile(path, original);

    await expect(session.run(request.signal, () => previewMcpFile({ path }, request))).resolves.toMatchObject({
      format: 'csv',
      tables: [{ delimiter: ';', headers: ['Fecha', 'Monto', 'Concepto'], rows: [{ row: 2 }] }],
      untrusted: { paths: expect.arrayContaining(['/tables/0/headers/0', '/tables/0/rows/0/cells/2']) },
    });

    expect(invoke).not.toHaveBeenCalled();

    const input = { requestId, account: { id: accountId }, files: [{ path, mapping }] };

    await expect(
      importMcpFiles({ ...input, amountMinor: '900' }, client, directory, request, invoke),
    ).resolves.toMatchObject({
      error: 'invalid_input',
    });

    await expect(importMcpFiles(input, client, directory, request, invoke)).resolves.toEqual({ status: 'decline' });

    expect(write).not.toHaveBeenCalled();
    expect(invoke.mock.calls[0][1]).toMatchObject({
      kind: 'prepare-import',
      readOnly: true,
      batch: {
        groups: [
          {
            rows: [
              {
                amountMinor: '12345',
                date: '2026-11-29',
                note: 'Synthetic books',
                file: { digest: createHash('sha256').update(original).digest('hex'), position: { row: 2 } },
              },
            ],
          },
        ],
      },
    });

    client.elicitInput.mockResolvedValue({ action: 'accept' });

    await expect(importMcpFiles(input, client, directory, request, invoke)).resolves.toEqual({ status: 'applied' });

    expect(ledger().movements[0].movement).toMatchObject({ kind: 'expense', amountMinor: '12345', date: '2026-11-29' });
    expect(client.elicitInput.mock.calls[0][0].message).toContain('untrusted text');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32')('rejects a symlink as the source file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-file-import-link-'));
  const path = join(directory, 'link.csv');
  const target = join(directory, 'synthetic.csv');

  try {
    await writeFile(target, 'Date,Amount\n2026-10-01,-1.25');

    await symlink(target, path);

    await expect(previewMcpFile({ path }, request)).resolves.toMatchObject({ error: 'file_read_invalid' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
