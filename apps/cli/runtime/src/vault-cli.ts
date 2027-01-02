import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

import { bootstrapPlanSchema, type ReviewPlan } from '@nive/finance';
import { z } from 'zod';

import { financeErrors } from './finance-errors';
import { VaultChanges } from './vault-changes';
import { FileVaultStorage, localHouseholdScope, type PinWrapping } from './vault-storage';
import { readPlanForApply } from './exported-plan';
import { startAgent } from './start-agent';
import { defaultUnlockIdle, maxUnlockDuration, type Notice } from './vault-protocol';
import { spaceReadBudgetMs } from './vault-space-status';
import { excludeRuntimeBackup } from './vault-keychain';
import type { ReportedNotice } from './vault-outbox';
import { requireTerminal, reviewInTerminal, reviewTerminal, terminalQuestion } from './terminal';
import {
  agentAvailable,
  approveReviewedPlan,
  callVault,
  type HouseholdCommand,
  type ReportBatch,
} from './vault-socket';

export function reportCliBatchNotice(json = false): ReportBatch {
  return async (notices, acknowledge) => {
    await writeCliBatchNotices(notices, json);

    // The command has already run. An unacknowledged notice can be delivered again.
    await acknowledge(notices.map(({ id }) => id)).catch(() => undefined);
  };
}

async function writeCliBatchNotices(notices: readonly ReportedNotice[], json = false) {
  if (!notices.length) {
    return;
  }

  const lines = notices.map(({ code, message = financeErrors.get(code) }) => {
    return json ? JSON.stringify({ notice: { code, message } }) : message;
  });

  await new Promise<void>((written, reject) => {
    process.stderr.write(`${lines.join('\n')}\n`, (failure) => (failure ? reject(failure) : written()));
  });
}

export async function readPlan(path: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => {
    throw new Error('invalid_plan');
  });

  try {
    const info = await file.stat();

    if (!info.isFile() || info.size > 4_000_000) {
      throw new Error();
    }

    const contents = await file.readFile('utf8');

    return JSON.parse(contents) as unknown;
  } catch {
    throw new Error('invalid_plan');
  } finally {
    await file.close();
  }
}

type VaultTerminal = {
  directory: string;
  origin: string;
  signal: AbortSignal;
  output: (value: string) => void;
};
type Invoke = (
  value: Parameters<typeof callVault>[1],
  notice?: (value: Notice) => Promise<boolean | string | void>,
) => ReturnType<typeof callVault>;

export async function runVaultCommand(
  command: string,
  options: { recovery?: string; for?: string; plan?: string; request?: string; json?: boolean },
  { directory, origin, signal, output }: VaultTerminal,
) {
  const expected = new Map([
    ['vault-status', 'json'],
    ['unlock', 'for'],
    ['bootstrap', 'plan'],
    ['pair', 'request'],
  ]);

  if (Object.entries(options).some(([name, value]) => value !== undefined && name !== expected.get(command))) {
    throw new Error('usage');
  }

  const invoke: Invoke = (value, notice) =>
    callVault(directory, value, signal, notice, reportCliBatchNotice(options.json));

  if (command === 'lock' || command === 'vault-status') {
    return localStatus(command, directory, invoke, output, options.json);
  }

  if (command === 'discard-pending-batch') {
    const result = await invoke({ kind: command });

    return showDiscardResult(result.status, output);
  }

  requireTerminal();

  if (command === 'bootstrap') {
    return bootstrap(options.plan, invoke, { directory, signal, output });
  }

  if (command === 'pair') {
    return pair(options.request, invoke, { signal, output });
  }

  await startAgent(directory, origin, signal);

  if (command === 'unlock') {
    const milliseconds = options.for === undefined ? defaultUnlockIdle : parseDuration(options.for);
    const pin = await readPin('Vault PIN: ', signal);

    const result = await invoke({ kind: 'unlock', pin, milliseconds });

    showPinProtection(result, output);

    output('Vault unlocked.');

    return 0;
  }

  if (command === 'init') {
    await invoke({ kind: 'check-init' });
  }

  const pin = await readPin('New vault PIN: ', signal);
  const match = await readPin('Confirm new vault PIN: ', signal);

  if (match !== pin) {
    throw new Error('pin-invalid');
  }

  await preparePinSetup(directory, signal, output);

  if (command === 'join') {
    const result = await invoke({ kind: 'join', pin }, pairingNotice(output));

    showPinProtection(result, output);

    output('Vault joined and unlocked.');

    return 0;
  }

  const result = await invoke({ kind: 'init', pin }, async (notice) => {
    if (!('recoverySaved' in notice)) {
      return;
    }

    output('Your backup is pending until Nive confirms it.');
    output(`Recovery words: ${notice.passphrase}`);
    output('Save these 12 words. Nive can’t recover them for you.');
    const answer = await terminalQuestion('Type saved once you’ve saved all 12 words: ', signal);

    return answer === 'saved';
  });

  showPinProtection(result, output);
  output('Vault initialized and unlocked. Your vault backup is ready to use.');

  return 0;
}

function pairingNotice(output: VaultTerminal['output']) {
  return async (notice: Notice) => {
    if (!('pairingCode' in notice)) {
      return;
    }

    output(`Vault pairing code: ${notice.pairingCode}`);
    output(`Approve at: ${notice.reviewUrl}`);
  };
}

function householdCommandScope(action: string, options: { scope?: string; for?: string; json?: boolean }) {
  const parsedScope = z.uuid().optional().safeParse(options.scope);

  if (
    !parsedScope.success ||
    !['status', 'link', 'unlock', 'lock', 'discard-pending-batch'].includes(action) ||
    (options.for !== undefined && action !== 'unlock') ||
    (options.json !== undefined && action !== 'status')
  ) {
    throw new Error('usage');
  }

  return parsedScope.data;
}

export async function runHouseholdCommand(
  action: string,
  options: { scope?: string; for?: string; json?: boolean },
  { directory, origin, signal, output }: VaultTerminal,
) {
  const scopeId = householdCommandScope(action, options);
  const invoke = (command: HouseholdCommand['command'], notice?: ReturnType<typeof pairingNotice>) =>
    callVault(directory, { kind: 'household', scopeId, command }, signal, notice, reportCliBatchNotice(options.json));

  if (action === 'discard-pending-batch') {
    const result = await invoke({ kind: action });

    return showDiscardResult(result.status, output);
  }

  if (action === 'status' || action === 'lock') {
    const kind = action === 'lock' ? 'lock' : 'vault-status';
    const running = await agentAvailable(directory);
    const result = await (running
      ? invoke(kind === 'vault-status' ? { kind, space: 'include' } : { kind })
      : localHouseholdStatus(kind, directory, scopeId, options.json));
    const { status } = result;

    if (options.json) {
      output(JSON.stringify(result));
    } else {
      output(`Household vault ${status.replaceAll('_', ' ')}.`);
      showPinProtection(result, output);
      showSpaceWarning(result, output);
    }

    return status === 'revoked' ? 1 : 0;
  }

  requireTerminal();

  if (action === 'link' && !process.stdout.isTTY) {
    throw new Error('terminal_required');
  }

  await startAgent(directory, origin, signal);

  if (action === 'unlock') {
    const milliseconds = options.for === undefined ? defaultUnlockIdle : parseDuration(options.for);
    const pin = await readPin('Household vault PIN: ', signal);

    const result = await invoke({ kind: 'unlock', pin, milliseconds });

    showPinProtection(result, output);

    output('Household vault unlocked.');

    return 0;
  }

  const pin = await readPin('New household vault PIN: ', signal);
  const match = await readPin('Confirm new household vault PIN: ', signal);

  if (match !== pin) {
    throw new Error('pin-invalid');
  }

  await preparePinSetup(directory, signal, output);

  const result = await invoke({ kind: 'join', pin }, pairingNotice(output));

  showPinProtection(result, output);

  output('Household vault linked and unlocked.');

  return 0;
}

function showDiscardResult(status: string, output: VaultTerminal['output']) {
  switch (status) {
    case 'pending_batch_saved':
      output('Your pending changes were already saved.');
      break;
    case 'pending_batch_discarded':
      output('Pending changes discarded from this device.');
      break;
    default:
      output('No pending changes.');
  }

  return 0;
}

async function localHouseholdStatus(
  kind: 'lock' | 'vault-status',
  directory: string,
  requested?: string,
  json = false,
) {
  const scope = await localHouseholdScope(directory, requested);

  if (kind === 'lock') {
    return { status: 'locked' };
  }

  const saved = await (scope && FileVaultStorage.open(directory, scope));

  if (saved) {
    const notices = await new VaultChanges(saved).describeNotices(saved.batchNotices);

    await writeCliBatchNotices(notices, json);
  }

  if (!saved || !saved.enrollment) {
    return { status: saved && saved.revoked ? 'revoked' : 'not_enrolled' };
  }

  return { status: 'locked', pinWrapping: saved.pinWrapping };
}

async function localStatus(
  kind: 'lock' | 'vault-status',
  directory: string,
  invoke: Invoke,
  output: VaultTerminal['output'],
  json = false,
) {
  const running = await agentAvailable(directory);

  if (!running) {
    const storage = await FileVaultStorage.open(directory);
    const revoked = kind === 'vault-status' && storage.revoked;

    const status = revoked ? 'revoked' : 'locked';

    output(json ? JSON.stringify({ status }) : `Vault ${status}.`);

    if (kind === 'vault-status') {
      if (storage.enrollment && !json) {
        showPinProtection({ pinWrapping: storage.pinWrapping }, output);
      }

      const notices = await new VaultChanges(storage).describeNotices(storage.batchNotices);

      await writeCliBatchNotices(notices, json);
    }

    return revoked ? 1 : 0;
  }

  const result = await invoke(kind === 'vault-status' ? { kind, space: 'include' } : { kind });

  if (json) {
    output(JSON.stringify(result));
  } else {
    const message =
      result.status === 'unlocked' && 'accounts' in result
        ? `Vault unlocked. ${result.accounts} accounts, ${result.transactions} transactions, ${result.budgets} budgets.`
        : `Vault ${result.status.replaceAll('_', ' ')}.`;

    output(message);
    showPinProtection(result, output);
    showSpaceWarning(result, output);
  }

  return result.status === 'revoked' ? 1 : 0;
}

export function showSpaceWarning(result: object, output: VaultTerminal['output']) {
  if ('spaceWarning' in result && typeof result.spaceWarning === 'string') {
    output(result.spaceWarning);
  }
}

export async function accountVaultSpace(directory: string, signal: AbortSignal) {
  const budget = AbortSignal.any([signal, AbortSignal.timeout(spaceReadBudgetMs)]);
  const result = await callVault(directory, { kind: 'vault-status', space: 'only' }, budget).catch(() => undefined);

  return result && 'space' in result ? { space: result.space, spaceWarning: result.spaceWarning } : {};
}

async function preparePinSetup(directory: string, signal: AbortSignal, output: VaultTerminal['output']) {
  output(
    'Backups such as Time Machine may include your runtime directory. Keep your recovery words outside this device.',
  );
  output('If you lose the keychain item that protects your PIN, use your recovery words in the web vault.');

  await excludeRuntimeBackup(directory, signal);
}

function showPinProtection(result: object, output: VaultTerminal['output']) {
  const mode = 'pinWrapping' in result ? (result.pinWrapping as PinWrapping | undefined) : undefined;

  if (mode === 'keychain-v2') {
    output('Your OS keychain protects your vault PIN.');
  } else if (mode === 'pin-only-v1') {
    output(
      'Warning: Your vault uses PIN-only protection. Someone with a copy of the vault file can guess the PIN offline.',
    );
  }
}

type VaultTerminalReview = Pick<VaultTerminal, 'directory' | 'signal' | 'output'>;

async function bootstrap(path: string | undefined, invoke: Invoke, { signal, output }: VaultTerminalReview) {
  if (!path) {
    throw new Error('usage');
  }

  const file = await readPlanForApply(path);
  const parsed = bootstrapPlanSchema.safeParse(file.value);

  if (!parsed.success) {
    throw new Error('invalid_plan');
  }

  const plan = parsed.data;
  const digest = await reviewVaultPlan({ kind: 'bootstrap', plan }, signal, process.stdout);

  if (!digest) {
    output('Plan declined.');

    return 0;
  }

  const result = await invoke({ kind: 'bootstrap', plan }, async (notice) => approveReviewedPlan(notice, digest));

  await file.complete(result.status);

  const messages = new Map([
    ['already_applied', 'Plan already applied.'],
    ['applied', 'Plan applied.'],
    ['declined', 'Plan declined.'],
  ]);

  output(messages.get(result.status) ?? 'Plan did not apply.');

  return 0;
}

async function pair(
  requestId: string | undefined,
  invoke: Invoke,
  { signal, output }: Pick<VaultTerminal, 'signal' | 'output'>,
) {
  const id = z.uuid().safeParse(requestId);

  if (!id.success) {
    throw new Error('usage');
  }

  const entry = await terminalQuestion('Browser pairing code: ', signal, true);
  const code = entry.replaceAll(' ', '');

  if (!/^\d{8}$/.test(code)) {
    throw new Error('invalid_code');
  }

  const answer = await terminalQuestion(`Approve browser pairing request ${id.data}? [y/N] `, signal);

  if (answer !== 'y') {
    output('Pairing declined.');

    return 0;
  }

  await invoke({ kind: 'pair', requestId: id.data, code });

  output('Browser device approved.');

  return 0;
}

async function readPin(label: string, signal: AbortSignal) {
  const pin = await terminalQuestion(label, signal, true);

  if (!/^\d{6}$/.test(pin)) {
    throw new Error('pin-invalid');
  }

  return pin;
}

export function parseDuration(value: string): number {
  const match = /^(\d{1,5})(m|h)$/.exec(value);
  const minutes = Number(match?.[1]) * (match?.[2] === 'h' ? 60 : 1);

  if (!match || minutes <= 0 || minutes * 60_000 > maxUnlockDuration) {
    throw new Error('invalid_duration');
  }

  return minutes * 60_000;
}

export function reviewVaultPlan(
  plan: Exclude<ReviewPlan, { kind: 'import' }>,
  signal: AbortSignal,
  output: NodeJS.WriteStream,
) {
  return reviewInTerminal(plan, reviewTerminal(signal, output));
}
