import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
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

    client.elicitInput.mockResolvedValueOnce({ action: 'accept' });

    await expect(session.run(request.signal, () => previewMcpFile({ path }, client, request))).resolves.toMatchObject({
      format: 'csv',
      tables: [{ delimiter: ';', headers: ['Fecha', 'Monto', 'Concepto'], rows: [{ row: 2 }] }],
      untrusted: { paths: expect.arrayContaining(['/tables/0/headers/0', '/tables/0/rows/0/cells/2']) },
    });

    expect(invoke).not.toHaveBeenCalled();
    expect(client.elicitInput.mock.calls[0][0].message).toContain(
      'Share this file’s headers and up to five sample rows per sheet with your AI assistant?',
    );

    const input = { requestId, account: { id: accountId }, files: [{ path, mapping }] };

    await expect(
      importMcpFiles({ ...input, amountMinor: '900' }, client, directory, request, invoke),
    ).resolves.toMatchObject({
      error: 'invalid_input',
    });

    client.elicitInput.mockResolvedValueOnce({ action: 'accept' });

    await expect(importMcpFiles(input, client, directory, request, invoke)).resolves.toEqual({ status: 'decline' });

    expect(client.elicitInput.mock.calls[1][0].message).toContain(
      'Allow Nive to read this file for import? You’ll review the rows before saving them.',
    );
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
    expect(client.elicitInput.mock.calls[2][0].message).toContain('untrusted text');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32')('asks for the resolved path before previewing through a symlink', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-file-import-link-'));
  const link = join(directory, 'parent-link');
  const path = join(link, 'synthetic.csv');
  const target = join(directory, 'synthetic.csv');
  const { client } = importFixture();

  try {
    await writeFile(target, 'Date,Amount\n2026-10-01,-1.25');

    await symlink(directory, link);

    await expect(previewMcpFile({ path }, client, request)).resolves.toMatchObject({ error: 'file_approval_denied' });

    const resolved = await realpath(target);

    expect(client.elicitInput.mock.calls[0][0].message).toContain(JSON.stringify(resolved));

    client.elicitInput.mockResolvedValueOnce({ action: 'accept' });

    await expect(previewMcpFile({ path }, client, request)).resolves.toMatchObject({
      tables: [{ headers: ['Date', 'Amount'] }],
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('checks every source approval before parsing any file or calling the vault', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-file-import-denied-'));
  const path = join(directory, 'first.csv');
  const second = join(directory, 'second.csv');
  const { client, invoke } = importFixture();

  try {
    await writeFile(path, Uint8Array.of(0xff));

    await writeFile(second, 'Date,Amount\n2026-10-01,-1.25');

    const ineligible = join(directory, 'directory.csv');

    await mkdir(ineligible);

    const input = {
      requestId,
      account: { id: accountId },
      files: [
        { path, mapping },
        { path: second, mapping },
      ],
    };

    client.getClientCapabilities.mockReturnValue({});

    for (const candidate of [path, join(directory, 'missing.csv'), ineligible]) {
      await expect(previewMcpFile({ path: candidate }, client, request)).resolves.toMatchObject({
        error: 'file_approval_unavailable',
      });
    }

    await expect(
      importMcpFiles(
        {
          ...input,
          files: [{ path: join(directory, 'missing.csv'), mapping }],
        },
        client,
        directory,
        request,
        invoke,
      ),
    ).resolves.toMatchObject({ error: 'file_approval_unavailable' });

    expect(client.elicitInput).not.toHaveBeenCalled();

    client.getClientCapabilities.mockReturnValue({ elicitation: { form: {} } });
    client.elicitInput.mockResolvedValueOnce({ action: 'accept' });

    await expect(importMcpFiles(input, client, directory, request, invoke)).resolves.toMatchObject({
      error: 'file_approval_denied',
    });

    expect(invoke).not.toHaveBeenCalled();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('rejects CFDI XML with an unquoted attribute', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-file-import-xml-'));
  const path = join(directory, 'synthetic.xml');
  const { client } = importFixture();

  try {
    await writeFile(
      path,
      '<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0" TipoDeComprobante="I" Total=50/>',
    );

    client.elicitInput.mockResolvedValueOnce({ action: 'accept' });

    await expect(previewMcpFile({ path }, client, request)).resolves.toMatchObject({ error: 'file_xml_invalid' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('reports the allocation limit for a single payment complement', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-file-import-allocations-'));
  const path = join(directory, 'synthetic.xml');
  const { client } = importFixture();
  const allocation =
    '<p:DoctoRelacionado IdDocumento="10000000-0000-4000-8000-000000000001" MonedaDR="MXN" ImpPagado="1"/>';

  try {
    await writeFile(
      path,
      `<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0" TipoDeComprobante="P">
        <c:Complemento><p:Pagos xmlns:p="http://www.sat.gob.mx/Pagos20" Version="2.0">
          <p:Pago FechaPago="2026-11-10T16:05:00" MonedaP="MXN" Monto="51">${allocation.repeat(51)}</p:Pago>
        </p:Pagos></c:Complemento>
      </c:Comprobante>`,
    );

    client.elicitInput.mockResolvedValueOnce({ action: 'accept' });

    await expect(previewMcpFile({ path }, client, request)).resolves.toMatchObject({
      error: 'file_cfdi_allocations_limit',
      message:
        'This payment complement covers more than 50 invoice allocations. Choose a payment complement with 50 or fewer allocations.',
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
