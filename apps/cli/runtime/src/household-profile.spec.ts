import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  createHouseholdLedger,
  householdLedgerObjectId,
  type HouseholdLedger,
  type HouseholdRole,
} from '@nive/household';
import {
  syncBatchSchema,
  syncCheckpointMessage,
  syncReadSchema,
  vaultLocalKey,
  type MembershipHead,
  type SyncEvent,
} from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import { parseHouseholdArgs } from './household-cli';
import { readHouseholdSession, queryHousehold } from './household-ledger';
import { runHouseholdProfile } from './household-profile';
import type { HouseholdProfile } from './household-profile-protocol';
import { VaultAgent } from './vault-agent';
import { newBinding, RuntimeCustody } from './vault-custody';
import type { VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import type { VaultLedgerSession } from './vault-ledger-session';
import { startVaultSocket } from './vault-socket';
import { FileVaultStorage } from './vault-storage';

const origin = 'https://nive.example.test';
const dist = resolve(import.meta.dirname, '../../../../dist/apps/cli/runtime');
const execute = promisify(execFile);
const target = { product: 'synthetic-example' as const, tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() };
const identity = { role: 'owner', self: crypto.randomUUID() } as const;
const owner = { id: crypto.randomUUID(), name: 'Marina' };
const member = { id: crypto.randomUUID(), name: 'Rene' };
const create = { kind: 'create', name: owner.name, currency: 'MXN', householdName: 'Casa' } as const;
const rename = { kind: 'rename', name: 'Mari' } as const;
const head: MembershipHead = {
  ownerId: crypto.randomUUID(),
  key: { ...vaultLocalKey(target), generation: 1 },
  pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
  members: new Map(),
  previouslyEnrolled: new Set(),
  rotating: false,
};

function profileFixture(ledger?: HouseholdLedger) {
  const controller = new AbortController();
  const readHousehold = vi.fn(async () => (ledger ? { revision: 7, value: ledger } : undefined));
  const writeObject = vi.fn(async () => undefined);
  const request = vi.fn(async (): Promise<{ role: HouseholdRole; self: string }> => ({ ...identity }));
  const session = {
    api: { request },
    signal: controller.signal,
    load: async () => ({ membership: { head, roster: {} }, replica: { readHousehold, writeObject } }),
  } as unknown as VaultLedgerSession;
  const approve = vi.fn(async (digest: string) => digest);

  return {
    run: (input: HouseholdProfile) => runHouseholdProfile(input, session, approve),
    session,
    approve,
    readHousehold,
    writeObject,
    request,
    controller,
  };
}

it.each([false, true])(
  'creates, reads and renames with Household blocks enabled = %s',
  async (householdBlocks) => {
    const directory = await mkdtemp(join(tmpdir(), 'nive-profile-'));
    const signal = new AbortController().signal;
    const events: SyncEvent[] = [];
    const api = {
      ownerId: head.ownerId,
      origin,
      csrf: 'test-csrf',
      async request(path: string, _signal: AbortSignal, body: unknown) {
        if (path.endsWith('/self')) {
          return identity;
        }

        if (path.endsWith('/participants')) {
          return [];
        }

        if (path.endsWith('/sync/pull')) {
          const { head: previous } = syncReadSchema.parse(body);
          const last = events.at(-1);

          return {
            protocol: 2,
            generation: head.key.generation,
            epoch: head.pin.epoch,
            phase: 'ready',
            writerAccepted: events.length,
            more: false,
            head: { cursor: last?.cursor ?? 0, checkpoint: last?.checkpoint ?? null },
            events: events.slice(previous.cursor),
          };
        }

        expect(path).toMatch(/\/sync\/push$/);
        const { protocols: _protocols, ...payload } = body as Record<string, unknown>;
        const { writes } = syncBatchSchema.parse(payload);
        const [{ expectedRevision, envelope }] = writes;

        expect(writes).toHaveLength(1);
        expect(expectedRevision).toBe(events.length);
        expect(envelope.context.objectId).toBe(householdLedgerObjectId);

        const cursor = events.length + 1;
        const previousCheckpoint = events.at(-1)?.checkpoint ?? null;
        const checkpoint = createHash('sha256')
          .update(syncCheckpointMessage(cursor, previousCheckpoint, envelope))
          .digest('base64url');

        events.push({ cursor, checkpoint, previousCheckpoint, envelope });

        return { protocol: 2, cursor, checkpoint };
      },
    } as unknown as VaultHttp;

    try {
      const storage = await FileVaultStorage.open(directory, target.scopeId);
      const binding = newBinding(api, head.key);
      const custody = await RuntimeCustody.open(storage, binding, new TextEncoder().encode('024681'), signal);

      try {
        await custody.device.unlock(true);

        await custody.vault.initialize(binding);

        await storage.setEnrollment({ binding, anchor: head.pin });

        const membership = {
          head,
          records: [],
          roster: {
            key: head.key,
            epoch: head.pin.epoch,
            phase: 'ready' as const,
            membership: { ownerId: head.ownerId, records: [] },
            devices: [],
            householdBlocks,
          },
        };
        const session: VaultLedgerSession = {
          signal,
          api,
          custody,
          load: async () => ({ membership, replica: new VaultLedger(storage, custody, membership, api, signal) }),
        };
        const approve = async (digest: string) => digest;

        await expect(readHouseholdSession(session)).rejects.toThrow('household_ledger_missing');

        await expect(
          runHouseholdProfile({ ...create, name: 'Another name' }, session, async (digest) => {
            await expect(runHouseholdProfile(create, session, approve)).resolves.toEqual({ status: 'applied' });

            return digest;
          }),
        ).rejects.toThrow('plan_changed');

        const snapshot = await readHouseholdSession(session, true);
        const [participant] = snapshot.ledger.members;

        expect(participant.id).not.toBe(identity.self);
        expect(snapshot.ledger).toEqual({
          ...createHouseholdLedger(create.currency, { id: participant.id, name: create.name }, create.householdName),
          version: householdBlocks ? 3 : 2,
        });
        expect(queryHousehold(snapshot, { query: 'members' })).toEqual({
          status: 'ok',
          data: { members: [{ ...participant, role: 'owner', self: true }] },
        });
        expect(queryHousehold(snapshot, { query: 'month', month: '2026-12' })).toMatchObject({
          status: 'ok',
          data: { currency: 'MXN', expenses: [], contributions: [] },
        });

        await expect(runHouseholdProfile(rename, session, approve)).resolves.toEqual({ status: 'applied' });

        const renamed = await readHouseholdSession(session, true);

        expect(renamed.ledger).toEqual({ ...snapshot.ledger, members: [{ ...participant, name: rename.name }] });
        expect(events).toHaveLength(2);
      } finally {
        custody.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  20_000,
);

it.each([
  { householdName: 'Casa', householdLine: 'Household name: "Casa"' },
  { householdName: '(none)', householdLine: 'Household name: "(none)"' },
  { householdName: undefined, householdLine: 'This Household will have no name.' },
])(
  'shows creation details for Household name $householdName and declines without approval',
  async ({ householdName, householdLine }) => {
    const { session, writeObject } = profileFixture();
    const decline = vi.fn(async () => undefined);
    const input = { ...create, householdName };

    await expect(runHouseholdProfile(input, session)).resolves.toEqual({ status: 'declined' });

    await expect(runHouseholdProfile(input, session, decline)).resolves.toEqual({ status: 'declined' });

    expect(decline).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/), session.signal, {
      scopeId: target.scopeId,
      revision: 0,
      lines: [
        expect.stringContaining('Household members will see'),
        `Your name: ${owner.name}`,
        'Currency: MXN',
        householdLine,
      ],
    });
    expect(writeObject).not.toHaveBeenCalled();
  },
);

it('refuses to create over an existing ledger', async () => {
  const { run, approve, writeObject } = profileFixture(createHouseholdLedger('USD', owner));

  await expect(run(create)).rejects.toThrow('household_profile_exists');

  expect(approve).not.toHaveBeenCalled();
  expect(writeObject).not.toHaveBeenCalled();
});

it.each([create, rename])('refuses $kind when the server reports a co-admin', async (input) => {
  const ledger = input.kind === 'create' ? undefined : createHouseholdLedger('MXN', owner);
  const { run, approve, request, writeObject } = profileFixture(ledger);

  request.mockResolvedValue({ role: 'co-admin', self: owner.id });

  await expect(run(input)).rejects.toThrow('household_owner_required');

  expect(approve).not.toHaveBeenCalled();
  expect(writeObject).not.toHaveBeenCalled();
});

it('requires the reviewed digest and stops when cancelled during approval', async () => {
  const { session, controller, writeObject } = profileFixture();

  await expect(runHouseholdProfile(create, session, async () => '0'.repeat(64))).rejects.toThrow('plan_changed');

  await expect(
    runHouseholdProfile(create, session, async (digest) => {
      controller.abort(new Error('cancelled'));

      return digest;
    }),
  ).rejects.toThrow('cancelled');

  expect(writeObject).not.toHaveBeenCalled();
});

it('reports plan_changed when a competing legacy write wins after the revision check', async () => {
  const { run, readHousehold, writeObject } = profileFixture();

  writeObject.mockImplementation(async () => {
    readHousehold.mockResolvedValue({ revision: 1, value: createHouseholdLedger('USD', member) });

    throw new Error('sync_batch_discarded');
  });

  await expect(run(create)).rejects.toThrow('plan_changed');

  expect(writeObject).toHaveBeenCalledWith(head, expect.anything(), 0);
});

it('reviews both names and changes only the owner’s member entry', async () => {
  const ledger = { ...createHouseholdLedger('MXN', owner), members: [owner, member] };
  const { run, session, approve, writeObject } = profileFixture(ledger);

  await expect(run(rename)).resolves.toEqual({ status: 'applied' });

  expect(approve).toHaveBeenCalledWith(expect.any(String), session.signal, {
    scopeId: target.scopeId,
    revision: 7,
    lines: [
      expect.stringContaining('Household members will see'),
      `Current name: ${owner.name}`,
      `New name: ${rename.name}`,
    ],
  });
  expect(writeObject).toHaveBeenCalledWith(head, { ...ledger, members: [{ ...owner, name: rename.name }, member] }, 7);
});

it('gets approval for the same name and succeeds without writing', async () => {
  const { run, approve, writeObject } = profileFixture(createHouseholdLedger('MXN', owner));

  await expect(run({ kind: 'rename', name: owner.name })).resolves.toEqual({ status: 'applied' });

  expect(approve).toHaveBeenCalledOnce();
  expect(writeObject).not.toHaveBeenCalled();
});

it.each(['revision', 'role'] as const)('invalidates a rename when the %s changes during review', async (change) => {
  const ledger = createHouseholdLedger('MXN', owner);
  const { session, request, readHousehold, writeObject } = profileFixture(ledger);

  await expect(
    runHouseholdProfile(rename, session, async (digest) => {
      if (change === 'revision') {
        readHousehold.mockResolvedValue({ revision: 8, value: ledger });
      } else {
        request.mockResolvedValue({ role: 'member', self: identity.self });
      }

      return digest;
    }),
  ).rejects.toThrow('plan_changed');

  expect(writeObject).not.toHaveBeenCalled();
});

it('parses scoped profile commands and validates the fields', async () => {
  await expect(
    parseHouseholdArgs([
      'profile',
      'create',
      '--name',
      ' Marina ',
      '--currency',
      'MXN',
      '--household-name',
      'Casa',
      '--scope',
      target.scopeId,
      '--json',
    ]),
  ).resolves.toEqual({
    json: true,
    command: { kind: 'household', scopeId: target.scopeId, command: { kind: 'household-profile', profile: create } },
  });

  await expect(parseHouseholdArgs(['profile', 'rename', '--name', rename.name])).resolves.toMatchObject({
    command: { command: { kind: 'household-profile', profile: rename } },
  });

  await expect(
    parseHouseholdArgs(['profile', 'create', '--name', owner.name, '--currency', 'BTC']),
  ).rejects.toMatchObject({ field: 'currency' });

  await expect(parseHouseholdArgs(['profile', 'create', '--name', owner.name])).rejects.toMatchObject({
    field: 'currency',
  });

  await expect(
    parseHouseholdArgs([
      'profile',
      'create',
      '--name',
      owner.name,
      '--currency',
      'MXN',
      '--household-name',
      ' '.repeat(3),
    ]),
  ).rejects.toMatchObject({ field: 'householdName' });

  await expect(parseHouseholdArgs(['profile', 'rename', '--name', 'X'.repeat(81)])).rejects.toMatchObject({
    field: 'name',
  });

  await expect(
    parseHouseholdArgs(['profile', 'rename', '--name', rename.name, '--id', owner.id]),
  ).rejects.toMatchObject({ field: 'arguments' });
});

it('refuses terminal profile writes for a different scope and for a locked Household', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-profile-cli-'));
  const storage = await FileVaultStorage.open(directory, target.scopeId);
  const binding = newBinding({ ownerId: head.ownerId, origin } as VaultHttp, head.key);

  await storage.setEnrollment({ binding, anchor: head.pin });

  const stop = await startVaultSocket(directory, origin);
  const cli = (args: string[]) =>
    execute(process.execPath, [join(dist, 'cli.mjs'), 'household', 'profile', ...args, '--json'], {
      env: { NIVE_RUNTIME_DIR: directory },
      timeout: 7_500,
    });

  try {
    await expect(
      cli(['create', '--name', owner.name, '--currency', 'MXN', '--scope', crypto.randomUUID()]),
    ).rejects.toMatchObject({
      stdout: expect.stringContaining('"error":"not_enrolled"'),
    });

    await expect(cli(['rename', '--name', rename.name, '--scope', target.scopeId])).rejects.toMatchObject({
      stdout: expect.stringContaining('"error":"locked"'),
    });
  } finally {
    await stop();

    await rm(directory, { recursive: true, force: true });
  }
});

it('prints a success sentence for each terminal profile write and preserves JSON output', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-profile-output-'));
  const invoke = vi.spyOn(VaultAgent.prototype, 'invoke').mockResolvedValue({ status: 'applied' });
  const stop = await startVaultSocket(directory, origin);
  const cli = (args: string[]) =>
    execute(process.execPath, [join(dist, 'cli.mjs'), 'household', 'profile', ...args, '--scope', target.scopeId], {
      env: { NIVE_RUNTIME_DIR: directory },
      timeout: 7_500,
    });

  try {
    const createArgs = ['create', '--name', owner.name, '--currency', 'MXN'];
    const renameArgs = ['rename', '--name', rename.name];

    await expect(cli(createArgs)).resolves.toMatchObject({ stdout: 'Household profile created.\n' });

    await expect(cli(renameArgs)).resolves.toMatchObject({ stdout: 'Your name in the Household was updated.\n' });

    await expect(cli([...createArgs, '--json'])).resolves.toMatchObject({ stdout: '{"status":"applied"}\n' });

    await expect(cli([...renameArgs, '--json'])).resolves.toMatchObject({ stdout: '{"status":"applied"}\n' });
  } finally {
    invoke.mockRestore();

    await stop();

    await rm(directory, { recursive: true, force: true });
  }
});

it.each([
  { name: 'nive_household_create_profile', profile: create, revision: 0 },
  { name: 'nive_household_rename_owner', profile: rename, revision: 7 },
])('dispatches $name over MCP and requires form approval', async ({ name, profile, revision }) => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-profile-mcp-'));
  const { kind: _kind, ...input } = profile;
  const digest = 'a'.repeat(64);
  const lines = [`New name: ${input.name}`];
  const invoke = vi
    .spyOn(VaultAgent.prototype, 'invoke')
    .mockImplementation(async (command, _notify, _confirm, signal, options) => {
      expect(command).toEqual({ kind: 'household-profile', profile });
      const approved = await options?.approve?.(digest, signal, { scopeId: target.scopeId, revision, lines });

      return { status: approved === digest ? 'applied' : 'declined' };
    });
  const stop = await startVaultSocket(directory, origin);
  const client = new Client(
    { name: 'profile-test', version: '1.0.0' },
    { capabilities: { elicitation: { form: {} } } },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(dist, 'main.mjs')],
    env: { NIVE_RUNTIME_DIR: directory },
    stderr: 'pipe',
  });
  let action: 'accept' | 'decline' = 'decline';

  client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    expect(params).toMatchObject({ mode: 'form', message: expect.stringContaining(`Revision ${revision}`) });
    expect(params.message).toContain(lines[0]);

    return { action };
  });

  try {
    await client.connect(transport);

    const call = (extra = {}) => client.callTool({ name, arguments: { ...input, scopeId: target.scopeId, ...extra } });

    await expect(call({ approved: true })).resolves.toMatchObject({ structuredContent: { error: 'invalid_input' } });

    expect(invoke).not.toHaveBeenCalled();

    await expect(call()).resolves.toMatchObject({ structuredContent: { status: 'declined' } });

    action = 'accept';

    await expect(call()).resolves.toMatchObject({ structuredContent: { status: 'applied' } });
  } finally {
    invoke.mockRestore();

    await client.close();

    await stop();

    await rm(directory, { recursive: true, force: true });
  }
});
