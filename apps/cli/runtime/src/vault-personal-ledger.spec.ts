import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  addAccount,
  canonicalFinanceInput,
  emptyLedger,
  type joinPersonalLedger,
  type loadPersonalLedgerBlocks,
  LedgerUpgradeRequired,
  parseLedger,
  type parsePersonalLedgerIndex,
  personalLedgerObjectId,
  postMovement,
} from '@nive/finance';
import {
  syncCheckpointMessage,
  type dataEnvelopeSchema,
  type wrappingContextSchema,
  syncPendingWriteSchema,
  syncReadSchema,
  syncWriteMembers,
  vaultLocalKey,
  type MembershipHead,
  type SyncEvent,
} from '@visomi-stack/shared-db';
import { replicaId, type PendingWrite } from '@visomi-stack/web-frontend-db';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { unzipSync } from 'fflate';
import { tsImport } from 'tsx/esm/api';
import { expect, it, vi } from 'vitest';

import { financePlanDigest } from './finance-protocol';
import { VaultAgent } from './vault-agent';
import { newBinding, RuntimeCustody } from './vault-custody';
import { VaultHttpError, type VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import { vaultCommand } from './vault-protocol';
import { startVaultSocket } from './vault-socket';
import { FileVaultStorage } from './vault-storage';

const syntheticPin = () => new TextEncoder().encode('024681');

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'nive-batch-'));
  const scope = { tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() };
  const head: MembershipHead = {
    ownerId: crypto.randomUUID(),
    key: { ...vaultLocalKey(scope), generation: 1 },
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const signal = new AbortController().signal;
  const events: SyncEvent[] = [];
  const requests: PendingWrite[] = [];
  let rejectSingle = false;
  const position = () => ({ cursor: events.length, checkpoint: events.at(-1)?.checkpoint ?? null });
  const api = {
    ownerId: head.ownerId,
    origin: 'http://localhost:8080',
    csrf: 'synthetic-csrf',
    async request(path: string, _signal: AbortSignal, body: unknown) {
      if (path.endsWith('/sync/checkpoint')) {
        return;
      }

      if (path.endsWith('/sync/pull')) {
        const request = syncReadSchema.parse(body);

        expect(request).toMatchObject({ protocols: [2] });

        if (request.capacity && request.capacity.bytes * 2 > 64 * 1024 * 1024) {
          throw new VaultHttpError(413, 'quota_exceeded');
        }

        return {
          protocol: 2,
          generation: 1,
          epoch: 1,
          phase: 'ready',
          writerAccepted: events.length,
          more: false,
          head: position(),
          events: events.slice(request.head.cursor),
        };
      }

      expect(path).toMatch(/\/sync\/push$/);
      const { protocols, ...payload } = body as PendingWrite & { protocols?: number[] };
      const write = syncPendingWriteSchema.parse(payload);

      requests.push(write);

      if (rejectSingle && write.writes.length === 1) {
        throw new VaultHttpError(413, 'quota_exceeded');
      }

      if (write.protocol === 2) {
        expect(protocols).toEqual([2]);
      }

      for (const { envelope } of syncWriteMembers(write)) {
        const before = position();
        const cursor = before.cursor + 1;

        expect(envelope.context.previousCheckpoint).toBe(before.checkpoint);
        const checkpoint = createHash('sha256')
          .update(syncCheckpointMessage(cursor, before.checkpoint, envelope))
          .digest('base64url');

        events.push({ cursor, checkpoint, previousCheckpoint: before.checkpoint, envelope });
      }

      return { ...position(), protocol: write.protocol };
    },
  } as unknown as VaultHttp;

  return {
    directory,
    head,
    signal,
    api,
    requests,
    rejectSingleWrites: (value: boolean) => {
      rejectSingle = value;
    },
  };
}

it.each([
  { scenario: 'an atomic indexed save', months: 1, exceedsQuota: false },
  { scenario: 'a staged indexed save', months: 80, exceedsQuota: false },
  { scenario: 'a rejected indexed save', months: 800, exceedsQuota: true },
])(
  'keeps the Personal ledger readable after $scenario',
  async ({ months, exceedsQuota }) => {
    const { directory, head, signal, api, requests, rejectSingleWrites } = await fixture();
    const binding = newBinding(api, head.key);
    const storage = await FileVaultStorage.open(directory);
    const custody = await RuntimeCustody.open(storage, binding, new TextEncoder().encode('024681'), signal);

    try {
      await custody.device.unlock(true);

      await custody.vault.initialize(binding);

      await storage.setEnrollment({ binding, anchor: head.pin });

      const store = new VaultLedger(storage, custody, { head, records: [] }, api, signal);
      const accountId = crypto.randomUUID();
      const base = addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' });
      const post = (ledger: typeof base, date: string) =>
        postMovement(ledger, crypto.randomUUID(), {
          accountId,
          kind: 'expense',
          amountMinor: '50',
          note: 'Synthetic',
          date,
        });
      const v2 = Array.from({ length: months }, (_, n) => `${2026 + n}-01-01`).reduce(post, base);

      await store.sync();

      const initial = exceedsQuota ? base : v2;

      await store.writeObject(head, initial, 0);

      await expect(store.read()).resolves.toEqual(initial);

      const initialPushes = requests.length;

      expect(initialPushes).toBeGreaterThan(0);

      const updated = post(v2, '2026-02-01');

      if (exceedsQuota) {
        await expect(store.writeObject(head, updated, 1)).rejects.toThrow('ledger_quota_exceeded');

        expect(requests).toHaveLength(initialPushes);

        await expect(store.read()).resolves.toEqual(initial);

        return;
      }

      await store.writeObject(head, updated, 1);

      const published = requests.slice(initialPushes).flatMap((write) => syncWriteMembers(write));

      expect(published.at(-1)?.envelope.context.objectId).toBe(personalLedgerObjectId);
      expect(published).toHaveLength(2);
      expect(requests.length).toBeGreaterThan(initialPushes);

      const index = await storage.unit(replicaId(binding.ownerId, head.key, head.key.scope), personalLedgerObjectId);
      const bytes = await custody.vault.decrypt(index!.context, index!);

      try {
        const value = JSON.parse(new TextDecoder().decode(bytes));

        expect(value.version).toBe(5);
        expect(value.blocks).toHaveLength(months + 1);
        expect(() => parseLedger(value)).toThrow(LedgerUpgradeRequired);
      } finally {
        bytes.fill(0);
      }

      const reopened = await FileVaultStorage.open(directory);
      const reopenedCustody = await RuntimeCustody.open(reopened, binding, new TextEncoder().encode('024681'), signal);

      try {
        await reopenedCustody.device.unlock();

        await reopenedCustody.vault.unlock(binding);

        const reader = new VaultLedger(reopened, reopenedCustody, { head, records: [] }, api, signal);

        await expect(reader.readObject()).resolves.toEqual({ revision: 2, value: updated });

        if (months === 1) {
          const renamed = {
            ...updated,
            accounts: updated.accounts.map((account) => ({ ...account, name: 'Renamed' })),
          };

          rejectSingleWrites(true);

          await expect(reader.writeObject(head, renamed, 2)).rejects.toThrow('sync_write_quota_exceeded');

          expect(requests.at(-1)?.writes).toHaveLength(1);

          await expect(reader.initialize(head)).resolves.toBeUndefined();

          await expect(reader.discardPendingBatch()).resolves.toEqual({ status: 'pending_batch_discarded' });

          await expect(reader.readObject()).resolves.toEqual({ revision: 2, value: updated });

          rejectSingleWrites(false);

          await expect(reader.writeObject(head, renamed, 2)).resolves.toBeUndefined();

          await expect(reader.readObject()).resolves.toEqual({ revision: 3, value: renamed });
        }
      } finally {
        reopenedCustody.close();
      }
    } finally {
      custody.close();

      await rm(directory, { recursive: true, force: true });
    }
  },
  15_000,
);

it('imports 3,001 rows over MCP and IPC, reopens the synced vault, and replays without duplicates', async () => {
  const { directory, head, signal, api, requests } = await fixture();
  const binding = newBinding(api, head.key);
  const storage = await FileVaultStorage.open(directory);
  const custody = await RuntimeCustody.open(storage, binding, syntheticPin(), signal);
  const accountId = crypto.randomUUID();
  const root = resolve(import.meta.dirname, '../../../..');
  const client = new Client(
    { name: 'nive-statement-test', version: '1.0.0' },
    { capabilities: { elicitation: { form: {} } } },
  );
  const origin = 'https://nive.example.test';
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(root, 'dist/apps/cli/runtime/main.mjs')],
    env: { NIVE_RUNTIME_DIR: directory, NIVE_WEB_ORIGIN: origin, LC_ALL: 'C' },
    stderr: 'pipe',
  });
  let store = new VaultLedger(storage, custody, { head, records: [] }, api, signal);
  let stop: (() => void) | undefined;
  let declineSecond = true;
  const reviews: number[] = [];
  const path = join(directory, 'statement.csv');
  const input = {
    requestId: crypto.randomUUID(),
    account: { id: accountId },
    files: [{ path, mapping: { date: 0, dateFormat: 'yyyy-mm-dd', amount: 1, reference: 2, fixedCurrency: 'MXN' } }],
  };

  // Use the signed sync fixture for the server and the normal stdio and authenticated
  // IPC transports. The fixture supplies the enrolled device instead of pairing it.
  const invoke = vi
    .spyOn(VaultAgent.prototype, 'invoke')
    .mockImplementation(async (raw, _notify, _confirm, ipcSignal, options) => {
      const command = vaultCommand.parse(raw);

      if (command.kind === 'prepare-import') {
        return store.prepareImport(head, command.batch, command.readOnly);
      }

      if (command.kind !== 'apply-plan' || !('batch' in command.plan)) {
        throw new Error('unexpected_command');
      }

      const digest = await financePlanDigest(command.plan, command.importSelections);
      const approved = await options?.approve?.(digest, ipcSignal);

      expect(approved).toBe(digest);

      return store.applyImport(head, command.plan, approved!, command.importSelections);
    });

  client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    if (params.mode === 'url') {
      throw new Error('expected_form');
    }

    const part = Number(/part (\d) of 2/.exec(params.message)?.[1]);

    if (part) {
      reviews.push(part);
      expect(params.message.length).toBeLessThan(2000);
      expect(params.message).toMatch(/SHA-256 [a-f0-9]{64}/);
    }

    return { action: part === 2 && declineSecond ? 'decline' : 'accept' };
  });
  const call = (requestId = input.requestId) =>
    client.callTool({ name: 'nive_import_file', arguments: { ...input, requestId } }, undefined, { timeout: 25_000 });

  try {
    await custody.device.unlock(true);

    await custody.vault.initialize(binding);

    await storage.setEnrollment({ binding, anchor: head.pin });

    await store.sync();

    await store.writeObject(
      head,
      addAccount(emptyLedger(), accountId, {
        name: 'Synthetic statement account',
        currency: 'MXN',
        openingMinor: '0',
      }),
      0,
    );

    const rows = Array.from(
      { length: 3_001 },
      (_, index) => `2026-${String(1 + Math.floor(index / 500)).padStart(2, '0')}-15,-1.23,synthetic-${index}`,
    );

    await writeFile(path, ['Date,Amount,Reference', ...rows].join('\n'), { mode: 0o600 });

    const closeSocket = await startVaultSocket(directory, origin);

    stop = closeSocket;

    await client.connect(transport);

    await expect(call()).resolves.toMatchObject({
      structuredContent: { status: 'decline', completedParts: 1, totalParts: 2 },
    });

    const partial = await store.read();

    expect(partial?.movements).toHaveLength(2_000);

    declineSecond = false;

    await expect(call()).resolves.toMatchObject({
      structuredContent: { status: 'applied', completedParts: 2, alreadyImportedRows: 2_000 },
    });

    await store.sync();

    const reopened = await FileVaultStorage.open(directory);
    const reopenedCustody = await RuntimeCustody.open(reopened, binding, syntheticPin(), signal);

    try {
      await reopenedCustody.device.unlock();

      await reopenedCustody.vault.unlock(binding);

      store = new VaultLedger(reopened, reopenedCustody, { head, records: [] }, api, signal);
      const saved = await store.read();

      expect(saved?.movements).toHaveLength(rows.length);
      expect(saved?.imports.map(({ rowOutcomes }) => rowOutcomes?.length)).toEqual([2_000, 1_001]);

      await expectReleasedLedger(root, reopened, reopenedCustody, saved!);

      const pushesBeforeReplay = requests.length;

      await expect(call(crypto.randomUUID())).resolves.toMatchObject({
        structuredContent: { status: 'already_applied', completedParts: 2, alreadyImportedRows: 3_001 },
      });

      const repeated = await store.read();

      expect(repeated?.movements).toHaveLength(rows.length);
      expect(requests).toHaveLength(pushesBeforeReplay);
      expect(reviews).toEqual([1, 2, 2]);
    } finally {
      reopenedCustody.close();
    }
  } finally {
    await client.close();

    stop?.();
    invoke.mockRestore();
    custody.close();

    await rm(directory, { recursive: true, force: true });
  }
}, 35_000);

async function expectReleasedLedger(
  root: string,
  storage: FileVaultStorage,
  custody: RuntimeCustody,
  expected: NonNullable<Awaited<ReturnType<VaultLedger['read']>>>,
) {
  const tag = 'b7de0fe4b195c4b2c5ca81c5469abeee0ede34e7';
  const finance = 'libs/shared/finance/src/lib';
  const cryptoContract = 'libs/shared/db/src/lib/crypto-contract.ts';
  const archive = execFileSync('git', ['archive', '--format=zip', tag, finance, cryptoContract], { cwd: root });
  const temporary = join(root, 'tmp');

  await mkdir(temporary, { recursive: true });

  const directory = await mkdtemp(join(temporary, 'ledger-0.3.0-'));

  try {
    const files = unzipSync(archive, { filter: ({ name }) => name.endsWith('.ts') && !name.endsWith('.spec.ts') });

    await Promise.all(
      Object.entries(files).map(([name, contents]) => writeFile(join(directory, name.split('/').at(-1)!), contents)),
    );

    const codec = await tsImport(join(directory, 'personal-ledger-codec.ts'), import.meta.url);
    const released = codec as {
      parsePersonalLedgerIndex: typeof parsePersonalLedgerIndex;
      loadPersonalLedgerBlocks: typeof loadPersonalLedgerBlocks;
      joinPersonalLedger: typeof joinPersonalLedger;
    };
    const contractModule = await tsImport(join(directory, 'crypto-contract.ts'), import.meta.url);
    const contracts = contractModule as {
      dataEnvelopeSchema: typeof dataEnvelopeSchema;
      wrappingContextSchema: typeof wrappingContextSchema;
    };
    const { ownerId, key } = custody.binding;
    const id = replicaId(ownerId, key, key.scope);
    const read = async (objectId: string) => {
      const saved = await storage.unit(id, objectId);
      const envelope = contracts.dataEnvelopeSchema.parse(saved);
      const plaintext = await custody.vault.decrypt(envelope.context, envelope);

      try {
        return { text: new TextDecoder().decode(plaintext), revision: envelope.context.revision };
      } finally {
        plaintext.fill(0);
      }
    };

    expect(contracts.wrappingContextSchema.safeParse(custody.binding).success).toBe(true);
    const savedIndex = await read(personalLedgerObjectId);
    const index = released.parsePersonalLedgerIndex(savedIndex.text);
    const { blocks } = await released.loadPersonalLedgerBlocks(index, read);

    const restored = released.joinPersonalLedger(index, blocks);

    expect(canonicalFinanceInput(restored) === canonicalFinanceInput(expected)).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
