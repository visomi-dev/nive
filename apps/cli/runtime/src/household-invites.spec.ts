import type { HouseholdLedger } from '@nive/household';
import {
  householdInviteLinkSchema,
  runtimeHouseholdInvitesBody,
  type RuntimeHouseholdInviteCommand,
} from '@nive/household/access';
import { niveVaultProduct } from '@visomi-stack/shared-db';
import type * as WebFrontendDb from '@visomi-stack/web-frontend-db';
import { signSyncRequest } from '@visomi-stack/web-frontend-db';
import { expect, it, vi } from 'vitest';

import { parseHouseholdArgs, runHouseholdLedgerCommand } from './household-cli';
import { runHouseholdInvites } from './household-invites';
import { runHouseholdTool } from './household-mcp';
import { runtimeCommandName, runtimeResultOutcome } from './runtime-telemetry';
import { retentionIntent, runVaultRuntimeCommand } from './vault-command';
import { VaultHttpError } from './vault-http';
import type { VaultLedgerSession } from './vault-ledger-session';
import type { Approve } from './vault-protocol';
import type * as VaultSocket from './vault-socket';
import { callVault } from './vault-socket';

vi.mock('@visomi-stack/web-frontend-db', async (importOriginal) => {
  const original = await importOriginal<typeof WebFrontendDb>();

  return { ...original, signSyncRequest: vi.fn().mockResolvedValue({}) };
});

vi.mock('./vault-socket', async (importOriginal) => {
  const original = await importOriginal<typeof VaultSocket>();

  return { ...original, callVault: vi.fn() };
});

const tenantId = '20000000-0000-4000-8000-000000000001';
const scopeId = '20000000-0000-4000-8000-000000000002';
const id = '20000000-0000-4000-8000-000000000003';
const owner = '20000000-0000-4000-8000-000000000004';
const expiresAt = '2027-01-08T10:00:00.000Z';
const secret = 'A'.repeat(43);
const email = 'invitee@example.test';
const name = 'Demo Person';
const create = { action: 'create', email, name, language: 'en' } as const;
const cancel = { action: 'cancel', id } as const;
const signal = new AbortController().signal;

function fixture() {
  const ledger: HouseholdLedger = {
    version: 2,
    name: 'Demo Household',
    currency: 'MXN',
    members: [{ id: owner, name: 'Demo Owner' }],
    expenses: [],
    contributions: [],
    inviteLabels: { [id]: { name: 'Saved Person' } },
  };
  const pending = { id, expiresAt, requested: false };
  const state: { role: string; epoch: number; revision: number; invites: (typeof pending)[]; busy: boolean } = {
    role: 'owner',
    epoch: 1,
    revision: 3,
    invites: [pending],
    busy: false,
  };
  const server = vi.fn(async (command: RuntimeHouseholdInviteCommand) => {
    switch (command.action) {
      case 'list':
        return { version: 1, action: 'list', invites: state.invites };
      case 'create':
        return { version: 1, action: 'create', id, secret };
      case 'cancel':
        return { version: 1, action: 'cancel', changed: true };
    }
  });
  const writeObject = vi.fn();
  const replica = {
    readHousehold: vi.fn(async () => ({ value: ledger, revision: state.revision })),
    requireNoPendingWrite: vi.fn(async () => {
      if (state.busy) {
        throw new Error('sync_batch_pending');
      }
    }),
    writeObject,
  };
  const api = {
    origin: 'https://nive.example.test',
    csrf: 'csrf',
    request: vi.fn(async (path: string, _signal: AbortSignal, body: { command: RuntimeHouseholdInviteCommand }) =>
      path.endsWith('/self') ? { role: state.role, self: owner } : server(body.command),
    ),
  };
  const key = {
    domain: 'private-resources',
    product: niveVaultProduct,
    generation: 1,
    scope: {
      kind: 'resource',
      tenantId,
      resourceId: scopeId,
      groupId: null,
    },
  };
  const session = {
    api,
    signal,
    custody: { binding: {}, device: {} },
    load: vi.fn(async () => ({ replica, membership: { head: { key, pin: { epoch: state.epoch } } } })),
  } as unknown as VaultLedgerSession;
  const approve = vi.fn<Approve>(async (digest) => digest);

  return { api, approve, ledger, replica, server, session, state, writeObject };
}

it.each([
  ['en', 'English'],
  ['es', 'Spanish'],
] as const)(
  'creates a valid %s link after approval and saves only the encrypted ledger label',
  async (language, label) => {
    const { approve, ledger, server, session, writeObject } = fixture();
    const escaped = 'Demo\u001b[31m Person';
    const result = await runHouseholdInvites({ ...create, name: escaped, language }, session, approve);

    expect(approve).toHaveBeenCalledOnce();
    expect(approve.mock.calls[0][2]).toMatchObject({
      scopeId,
      revision: 3,
      lines: expect.arrayContaining([
        'Household name: Demo Household',
        `Email: ${email}`,
        `The link opens in ${label}.`,
        expect.stringContaining('must still approve'),
      ]),
    });
    expect(approve.mock.calls[0][2]?.lines.join('\n')).not.toContain('\u001b');
    expect(server).toHaveBeenCalledExactlyOnceWith({ action: 'create', email });
    expect(writeObject).toHaveBeenCalledExactlyOnceWith(
      expect.any(Object),
      {
        ...ledger,
        inviteLabels: { [id]: { name: escaped } },
      },
      3,
    );
    expect(signSyncRequest).toHaveBeenCalledWith(
      expect.any(Object),
      1,
      runtimeHouseholdInvitesBody(1, { action: 'create', email }, 'csrf'),
      expect.any(Function),
    );

    expect(result).toMatchObject({
      status: 'invitation-created',
      data: { id, message: expect.stringContaining('only once') },
    });

    if (!('data' in result) || !result.data.link) {
      throw new Error('Expected an invitation link');
    }

    const link = new URL(result.data.link);
    const fragment = Object.fromEntries(new URLSearchParams(link.hash.slice(1)));

    expect(link.origin).toBe('https://nive.example.test');
    expect(link.pathname).toBe(`/app/${language}/household/invite`);
    expect(householdInviteLinkSchema.parse(fragment)).toEqual({ tenantId, scopeId, id, secret });
    expect(JSON.stringify([approve.mock.calls, writeObject.mock.calls, server.mock.calls])).not.toContain(secret);
    expect(runtimeResultOutcome(result, signal)).toBe('success');
  },
);

it('binds approval to the reviewed language', async () => {
  const { approve, server, session } = fixture();

  approve.mockResolvedValueOnce(undefined);

  await runHouseholdInvites(create, session, approve);

  const [englishDigest] = approve.mock.calls[0];

  approve.mockResolvedValueOnce(englishDigest);

  await expect(runHouseholdInvites({ ...create, language: 'es' }, session, approve)).rejects.toThrow('plan_changed');

  expect(server).not.toHaveBeenCalled();
});

it('lists saved names and cancels the exact invitation after approval', async () => {
  const { approve, server, session, writeObject } = fixture();

  await expect(runHouseholdInvites({ action: 'list' }, session, approve)).resolves.toMatchObject({
    status: 'invitations',
    data: { invites: [{ id, name: 'Saved Person', expiresAt, requested: false }] },
  });

  expect(approve).not.toHaveBeenCalled();

  await expect(runHouseholdInvites(cancel, session, approve)).resolves.toMatchObject({
    status: 'invitation-cancelled',
  });

  expect(approve.mock.calls[0][2]?.lines).toEqual(
    expect.arrayContaining(['Name: Saved Person', `Expires: ${expiresAt}`]),
  );
  expect(server).toHaveBeenLastCalledWith({ action: 'cancel', id, expected: { expiresAt, requested: false } });
  expect(writeObject).not.toHaveBeenCalled();
});

it.each([create, cancel])('declines $action without sending a change', async (command) => {
  const { approve, server, session } = fixture();

  approve.mockResolvedValue(undefined);

  await expect(runHouseholdInvites(command, session, approve)).resolves.toEqual({ status: 'declined' });

  expect(server.mock.calls.every(([input]) => input.action === 'list')).toBe(true);
});

it('refuses invitation changes in MCP without form elicitation', async () => {
  const client = { getClientCapabilities: () => ({}), elicitInput: vi.fn() };
  const request = { requestId: 1, signal, requiresApproval: false, markImportedText: vi.fn() };

  vi.mocked(callVault).mockClear();

  for (const [tool, input] of [
    ['nive_household_invite', { email, name, scopeId }],
    ['nive_household_invite_cancel', { id, scopeId }],
  ] as const) {
    await expect(runHouseholdTool(tool, input, client, '/synthetic', request)).resolves.toMatchObject({
      status: 'approval_required',
    });
  }

  expect(client.elicitInput).not.toHaveBeenCalled();
  expect(callVault).not.toHaveBeenCalled();
});

it.each([
  ['revision', (state: ReturnType<typeof fixture>['state']) => state.revision++],
  ['membership', (state: ReturnType<typeof fixture>['state']) => state.epoch++],
  [
    'role',
    (state: ReturnType<typeof fixture>['state']) => {
      state.role = 'member';
    },
  ],
  [
    'request',
    (state: ReturnType<typeof fixture>['state']) => {
      state.invites[0].requested = true;
    },
  ],
])('refuses cancellation if the reviewed %s changes', async (_label, change) => {
  const { approve, server, session, state } = fixture();

  approve.mockImplementation(async (digest) => {
    change(state);

    return digest;
  });

  await expect(runHouseholdInvites(cancel, session, approve)).rejects.toThrow('plan_changed');

  expect(server.mock.calls.every(([input]) => input.action === 'list')).toBe(true);
});

it('refuses an unapproved digest or a pending write before creating', async () => {
  const { approve, server, session, state } = fixture();

  approve.mockResolvedValue('0'.repeat(64));

  await expect(runHouseholdInvites(create, session, approve)).rejects.toThrow('plan_changed');

  state.busy = true;

  await expect(runHouseholdInvites(create, session, approve)).rejects.toThrow('sync_batch_pending');

  expect(server).not.toHaveBeenCalled();
});

it('cancels on a definite label rejection', async () => {
  const { approve, server, session, writeObject } = fixture();

  writeObject.mockRejectedValueOnce(new Error('sync_batch_discarded'));

  await expect(runHouseholdInvites(create, session, approve)).resolves.toMatchObject({
    status: 'invitation-label-rejected',
    data: { id, message: expect.stringContaining('cancelled') },
  });

  expect(server).toHaveBeenLastCalledWith({ action: 'cancel', id, expected: undefined });
});

it('reports the created invitation and preserves pending writes when label sync is uncertain', async () => {
  const { approve, server, session, state, writeObject } = fixture();

  writeObject.mockImplementationOnce(() => {
    state.busy = true;

    return Promise.reject(new Error('sync_batch_pending'));
  });
  const result = await runHouseholdInvites(create, session, approve);

  expect(result).toMatchObject({
    status: 'invitation-uncertain',
    data: { id, message: expect.stringContaining('Check pending invitations') },
  });
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(server).toHaveBeenCalledOnce();
  expect(runtimeResultOutcome(result, signal)).toBe('error');
});

it('reports an uncertain create response without retrying or saving an invitation name', async () => {
  const { approve, server, session, writeObject } = fixture();
  const value = { kind: 'household-invites', command: create } as const;

  server.mockRejectedValueOnce(new VaultHttpError(503));

  expect(retentionIntent(value)).toBeUndefined();

  await expect(runVaultRuntimeCommand(value, session, false)).rejects.toThrow('invalid');

  await expect(runVaultRuntimeCommand(value, session, true, undefined, approve)).rejects.toThrow(
    'household_invite_change_unknown',
  );

  expect(server).toHaveBeenCalledOnce();
  expect(writeObject).not.toHaveBeenCalled();
});

it('requires a Household admin and explains when the server route is missing', async () => {
  const { approve, server, session, state } = fixture();

  state.role = 'member';

  await expect(runHouseholdInvites(create, session, approve)).rejects.toThrow('household_invite_admin_required');

  expect(approve).not.toHaveBeenCalled();
  expect(server).not.toHaveBeenCalled();

  state.role = 'co-admin';
  server.mockRejectedValueOnce(new VaultHttpError(404, 'not_found'));

  await expect(runHouseholdInvites({ action: 'list' }, session)).rejects.toThrow('household_invites_server_upgrade');
});

it('parses invitation commands and uses fixed telemetry names', async () => {
  const args = ['invite', '--email', email, '--name', name, '--scope', scopeId, '--json'];
  const cancelArgs = ['invite', 'cancel', '--id', id];

  await expect(parseHouseholdArgs(args)).resolves.toEqual({
    json: true,
    command: { kind: 'household', scopeId, command: { kind: 'household-invites', command: create } },
  });

  await expect(parseHouseholdArgs([...args, '--language', 'es'])).resolves.toMatchObject({
    command: { command: { kind: 'household-invites', command: { ...create, language: 'es' } } },
  });

  await expect(parseHouseholdArgs(cancelArgs)).resolves.toMatchObject({
    command: { command: { kind: 'household-invites', command: cancel } },
  });

  await expect(parseHouseholdArgs([...args, '--yes'])).rejects.toThrow();

  expect(runtimeCommandName(['household', ...args])).toBe('household invite');
  expect(runtimeCommandName(['household', ...cancelArgs])).toBe('household invite cancel');
});

it('returns the normal input error for an invalid language in CLI and MCP', async () => {
  const client = { getClientCapabilities: () => ({ elicitation: { form: {} } }), elicitInput: vi.fn() };
  const request = { requestId: 1, signal, markImportedText: vi.fn() };

  vi.mocked(callVault).mockClear();

  await expect(
    runHouseholdTool('nive_household_invite', { email, name, language: 'fr' }, client, '/synthetic', request),
  ).resolves.toMatchObject({ error: 'invalid_input', field: 'language' });

  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

  try {
    const args = ['invite', '--email', email, '--name', name, '--language', 'fr', '--json'];

    await expect(runHouseholdLedgerCommand(args, '/synthetic', signal)).resolves.toBe(1);

    const [output] = stdout.mock.calls[0];

    expect(JSON.parse(String(output))).toMatchObject({
      status: 'error',
      error: 'invalid_input',
      field: 'command.language',
    });
    expect(callVault).not.toHaveBeenCalled();
  } finally {
    stdout.mockRestore();
  }
});
