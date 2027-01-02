import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { importDigest } from '@nive/finance';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

import { importMcpFiles, previewMcpFile, setMcpOwnerRfc } from './file-import-mcp';
import { accountId, importFixture, request, requestId } from './finance-import.fixture';
import { McpSession } from './mcp-session';

const mapping = { date: 0, dateFormat: 'dd/mm/yyyy', amount: 1, fixedCurrency: 'MXN', decimal: ',', note: 2 };

it('asks to clear the saved RFC and approves the original change-plan digest', async () => {
  const { client, invoke, ledger, receivedApproval, save } = importFixture();
  const digest = createHash('sha256')
    .update(`{"operations":[{"kind":"set_owner_rfc","rfc":null}],"requestId":"${requestId}"}`)
    .digest('hex');

  save({ ...ledger(), ownerRfc: 'ZZZ010101Z90' });
  client.elicitInput.mockResolvedValueOnce({ action: 'accept' });

  await expect(setMcpOwnerRfc({ requestId, rfc: null }, client, '/synthetic', request, invoke)).resolves.toMatchObject({
    status: 'applied',
  });

  const message = client.elicitInput.mock.lastCall?.[0].message;

  expect(message).toContain('Clear your saved RFC.');
  expect(message).not.toMatch(/Save your RFC|\{"rfc":null\}/);
  expect(message).toContain(`SHA-256 ${digest}`);
  expect(receivedApproval).toHaveBeenCalledWith(digest);
  expect(ledger().ownerRfc).toBeUndefined();
});

it.each(['statement', 'invoice-only'])('requires choosing the saved account for a %s file retry', async (source) => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-file-import-rfc-'));
  const paths = ['statement.csv', 'invoice.xml', 'payment.xml'].map((name) => join(directory, name));
  const { client, invoke, ledger, restart, write } = importFixture();
  const owner = 'ZZZ010101Z90';
  const invoice = randomUUID();
  const payment = randomUUID();
  const xml = (uuid: string, attributes: string, complement = '') => `
    <c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0" ${attributes}>
      <c:Emisor Rfc="${owner}"/><c:Receptor Rfc="QQQ010101Q90" Nombre="Synthetic Customer"/>
      <c:Complemento>
        <t:TimbreFiscalDigital xmlns:t="http://www.sat.gob.mx/TimbreFiscalDigital" UUID="${uuid}"/>
        ${complement}
      </c:Complemento>
    </c:Comprobante>`;
  const account = { name: 'Synthetic checking', currency: 'MXN', openingMinor: '100000' };
  const statement = source === 'statement';
  const files = statement
    ? [{ path: paths[0], mapping: { ...mapping, reference: 3 } }, { path: paths[1] }, { path: paths[2] }]
    : [{ path: paths[1] }];
  const importFiles = (destination: typeof account | { id: string } = account) =>
    importMcpFiles({ account: destination, files, requestId: randomUUID() }, client, directory, request, invoke);

  try {
    await Promise.all([
      writeFile(paths[0], 'Fecha;Monto;Concepto;Referencia\n10/11/2026;62,47;Synthetic Customer;OP-1'),
      writeFile(
        paths[1],
        xml(
          invoice,
          'TipoDeComprobante="I" MetodoPago="PPD" Moneda="MXN" Total="62.47" Fecha="2026-10-12T10:41:00"',
        ).replace(
          '<c:Complemento>',
          `<c:Conceptos><c:Concepto Descripcion="${'a'.repeat(139)} truncated"/></c:Conceptos><c:Complemento>`,
        ),
      ),
      writeFile(
        paths[2],
        xml(
          payment,
          'TipoDeComprobante="P"',
          `
        <p:Pagos xmlns:p="http://www.sat.gob.mx/Pagos20" Version="2.0">
          <p:Pago FechaPago="2026-11-10T16:05:00" MonedaP="MXN" Monto="62.47" NumOperacion="OP-1">
            <p:DoctoRelacionado IdDocumento="${invoice}" MonedaDR="MXN" ImpPagado="62.47"/>
          </p:Pago>
        </p:Pagos>`,
        ),
      ),
    ]);

    for (const _file of files) {
      client.elicitInput.mockResolvedValueOnce({ action: 'accept' });
    }
    client.elicitInput.mockResolvedValueOnce({
      action: 'accept',
      content: statement ? { group_1_row_2: 'skip', group_1_row_3: 'skip' } : { group_1_row_1: 'skip' },
    });

    await expect(importFiles()).resolves.toEqual({ status: 'applied' });

    const review = client.elicitInput.mock.lastCall?.[0].message;

    expect(review).toContain(`"${'a'.repeat(139)}" · Description clipped at 140 characters`);

    const first = ledger();
    const savedAccount = first.accounts[1];

    expect(savedAccount).toMatchObject(account);
    expect(first.imports[0].rowOutcomes?.map(({ outcome }) => outcome)).toEqual(
      statement ? ['post', 'deferred', 'deferred'] : ['deferred'],
    );
    expect(first.movements).toHaveLength(statement ? 1 : 0);

    client.elicitInput.mockResolvedValueOnce({ action: 'accept' });

    await expect(
      setMcpOwnerRfc({ requestId: randomUUID(), rfc: owner }, client, directory, request, invoke),
    ).resolves.toMatchObject({ status: 'applied' });

    expect(ledger().ownerRfc).toBe(owner);
    restart();

    const beforeRetry = ledger();

    write.mockClear();

    for (const _file of files) {
      client.elicitInput.mockResolvedValueOnce({ action: 'accept' });
    }

    const session = new McpSession();

    await expect(session.run(request.signal, () => importFiles())).resolves.toEqual({
      status: 'needs_review',
      unresolved: [{ group: 1, account: true, rows: [] }],
      message:
        'You already created an account with this import. Choose “Synthetic checking” and review the plan again.',
      untrusted: { provenance: 'possibly-imported-file', paths: ['/message'] },
    });

    expect(write).not.toHaveBeenCalled();
    expect(ledger()).toEqual(beforeRetry);

    for (const _file of files) {
      client.elicitInput.mockResolvedValueOnce({ action: 'accept' });
    }
    client.elicitInput.mockResolvedValueOnce({
      action: 'accept',
      content: statement ? { group_1_row_2: 'post' } : { group_1_row_1: 'post' },
    });

    await expect(importFiles({ id: savedAccount.id })).resolves.toEqual({ status: 'applied' });

    const prepared = invoke.mock.calls.flatMap(([, command]) =>
      command.kind === 'prepare-import' ? [command.batch] : [],
    );

    expect(prepared[0].requestId).not.toBe(prepared[1].requestId);
    const parsedDigests = await Promise.all(
      prepared.map((batch) =>
        importDigest({
          ...batch,
          groups: batch.groups.map(({ rows, ...group }) => ({
            ...group,
            rows: rows.map(({ file: _file, ...row }) => row),
          })),
        }),
      ),
    );

    expect(parsedDigests[0]).not.toBe(parsedDigests[1]);
    expect(client.elicitInput.mock.lastCall?.[0].message).toContain(
      `Replay ${statement ? 1 : 0} · Review 1 · Create 0 accounts`,
    );

    const after = ledger();

    expect(after.accounts).toEqual(first.accounts);
    expect(after.movements).toEqual(first.movements);
    expect(after.pendingCfdi).toMatchObject([
      {
        uuid: invoice,
        accountId: savedAccount.id,
        payments: statement ? [{ uuid: payment, movementId: first.movements[0].id, amountMinor: '6247' }] : [],
      },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('marks both worksheet names in an XLSX preview as untrusted', async () => {
  const fixture = new URL('../../../../libs/shared/finance/fixtures/synthetic-statement.xlsx', import.meta.url);
  const bytes = await readFile(fixture);
  const files = unzipSync(bytes);
  const workbook = 'xl/workbook.xml';

  files[workbook] = strToU8(strFromU8(files[workbook]).replace('Synthetic bank', 'Synthetic (bank)'));

  const directory = await mkdtemp(join(tmpdir(), 'nive-workbook-preview-'));
  const path = join(directory, 'synthetic.xlsx');
  const session = new McpSession();
  const { client } = importFixture();

  try {
    await writeFile(path, zipSync(files));

    client.elicitInput.mockResolvedValueOnce({ action: 'accept' });

    await expect(session.run(request.signal, () => previewMcpFile({ path }, client, request))).resolves.toMatchObject({
      format: 'xlsx',
      tables: [{ sheet: 'Synthetic (bank)', sourceSheet: 'Synthetic _bank_' }],
      untrusted: { paths: expect.arrayContaining(['/tables/0/sheet', '/tables/0/sourceSheet']) },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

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

it('shows the resolved file path as a single quoted value and exposes the connection before a decline', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-file-path-'));
  const path = join(directory, 'Synthetic\u2028SHA-256 fake\u2029\u202e.csv');
  const { client } = importFixture();
  const session = new McpSession();

  try {
    await writeFile(path, 'Date,Amount\n2026-11-02,100');

    await expect(
      session.run(request.signal, (requiresApproval, markImportedText) =>
        previewMcpFile({ path }, client, { ...request, requiresApproval, markImportedText }),
      ),
    ).resolves.toMatchObject({ error: 'file_approval_denied' });

    const message = client.elicitInput.mock.lastCall?.[0].message;

    expect(message?.split('\n')).toHaveLength(2);
    expect(message).toContain('Synthetic\\u2028SHA-256 fake\\u2029\\u202e.csv"');

    await expect(session.run(request.signal, async (requiresApproval) => ({ requiresApproval }))).resolves.toEqual({
      requiresApproval: true,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
