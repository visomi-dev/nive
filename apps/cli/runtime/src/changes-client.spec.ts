import { afterEach, expect, it, vi } from 'vitest';

import { runChangesCli, runChangesTool } from './changes-client';
import { callVault } from './vault-socket';

vi.mock('./vault-socket', () => ({ callVault: vi.fn() }));
vi.mock('./terminal', () => ({ requireTerminal: () => undefined }));
vi.mock('./runtime-telemetry', () => ({ commandActivity: () => undefined }));

const id = 'cc22b797-914b-485d-99e2-e42da5d5b4c0';
const signal = new AbortController().signal;
const client = { getClientCapabilities: () => ({ elicitation: { form: {} } }), elicitInput: vi.fn() };

afterEach(() => vi.restoreAllMocks());

it.each([
  { status: 'locked', error: 'locked', message: 'Vault locked.' },
  { status: 'uninitialized', error: 'not_enrolled', message: 'Run nive init or nive join first.' },
  { status: 'plan_changed', error: 'plan_changed', message: 'The plan changed after review.' },
  { status: 'unexpected', error: 'unavailable', message: 'Nive could not complete the request.' },
])('reports $status as a failure in CLI and MCP', async ({ status, error, message }) => {
  vi.mocked(callVault).mockResolvedValue({ status });
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

  await expect(runChangesCli(['changes', 'reapply', '--id', id], '/synthetic', signal)).resolves.toBe(1);

  expect(stdout).toHaveBeenCalledWith(expect.stringContaining(message));
  expect(stdout).not.toHaveBeenCalledWith(expect.stringContaining('Change saved.'));

  await expect(runChangesCli(['changes', 'discard', '--id', id, '--json'], '/synthetic', signal)).resolves.toBe(1);

  expect(stdout).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify(error)));

  await expect(
    runChangesTool('nive_reapply_change', { id }, client, '/synthetic', { signal, requestId: 1 }),
  ).resolves.toMatchObject({ error, message: expect.stringContaining(message) });
});

it('reports a confirmed save only for a successful reapply', async () => {
  vi.mocked(callVault).mockResolvedValue({ status: 'applied' });
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

  await expect(runChangesCli(['changes', 'reapply', '--id', id], '/synthetic', signal)).resolves.toBe(0);

  expect(stdout).toHaveBeenCalledWith('Change saved.\n');

  await expect(
    runChangesTool('nive_reapply_change', { id }, client, '/synthetic', { signal, requestId: 1 }),
  ).resolves.toEqual({ status: 'applied' });

  await expect(
    runChangesTool('nive_discard_change', { id }, client, '/synthetic', { signal, requestId: 2 }),
  ).resolves.toMatchObject({ error: 'unavailable' });
});

it('names the private files and the recovery step when the sidecar is unreadable', async () => {
  vi.mocked(callVault).mockRejectedValue(new Error('changes_unreadable'));

  await expect(
    runChangesTool('nive_reapply_change', { id }, client, '/synthetic', { signal, requestId: 1 }),
  ).resolves.toMatchObject({
    error: 'changes_unreadable',
    message: expect.stringMatching(/vault\.json\.changes.*household-<scope-id>\.json\.changes.*backup name.*retry/),
  });
});

it('passes the overwrite flag only when requested, and refuses without elicitation', async () => {
  vi.mocked(callVault).mockClear();
  vi.mocked(callVault).mockResolvedValue({ status: 'applied' });
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);

  await runChangesCli(['changes', 'reapply', '--id', id, '--use-mine'], '/synthetic', signal);

  await runChangesTool('nive_reapply_change', { id }, client, '/synthetic', { signal, requestId: 1 });

  await runChangesTool('nive_reapply_change', { id, useMine: true }, client, '/synthetic', { signal, requestId: 2 });

  expect(vi.mocked(callVault).mock.calls.map((args) => args[1])).toEqual([
    { kind: 'changes-reapply', id, useMine: true },
    { kind: 'changes-reapply', id },
    { kind: 'changes-reapply', id, useMine: true },
  ]);

  await expect(
    runChangesTool(
      'nive_reapply_change',
      { id, useMine: true },
      {
        ...client,
        getClientCapabilities: () => ({}),
      },
      '/synthetic',
      { signal, requestId: 3 },
    ),
  ).resolves.toMatchObject({ error: 'change_approval_required' });

  expect(callVault).toHaveBeenCalledTimes(3);
});
