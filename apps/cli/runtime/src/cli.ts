import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';

import {
  accountOrigin,
  AccountClient,
  AccountHttpError,
  defaultWebOrigin,
  type AccountSession,
} from './account-client';
import { AccountCredentials } from './account-credential';
import { privatePathTimeoutMessage, runtimeDirectory } from './private-path';
import { retireAgent } from './start-agent';
import { financeCommands, financeUsage, runFinanceCommand } from './finance-cli';
import { fileImportUsage, isFileImportCommand, runFileImportCommand } from './file-import-cli';
import { invoiceBatchUsage, runInvoiceBatchCommand } from './invoice-batch-cli';
import { merchantUsage, runMerchantCommand } from './merchant-cli';
import { changesUsage, runChangesCli } from './changes-client';
import { changeErrors } from './vault-change-protocol';
import { financeErrors, ledgerUpgradeMessage, vaultRelinkMessage } from './finance-errors';
import { householdLedgerGroups, householdUsage, runHouseholdLedgerCommand } from './household-cli';
import { ownerRfcUsage, runOwnerRfcCommand } from './owner-rfc-cli';
import { paymentReminderUsage, runPaymentReminderCommand } from './payment-reminder-cli';
import { commandActivity, runtimeErrorOutcome } from './runtime-telemetry';
import { runTelemetryCommand } from './telemetry-consent';
import { accountVaultSpace, runHouseholdCommand, runVaultCommand, showSpaceWarning } from './vault-cli';
import { agentAvailable, callVault, ReportedBatchNotice } from './vault-socket';

const output = (message: string) => process.stdout.write(`${message}\n`);
const usage = [
  'Usage: nive login [--email <address>] | status | logout | init | join | unlock [--for <duration>] | lock | vault-status | pair --request <id> | bootstrap --plan <file.json>',
  'nive status [--json] | nive vault-status [--json]',
  'nive household status [--scope <id>] [--json] | nive household link|lock [--scope <id>]',
  'nive household unlock [--scope <id>] [--for <duration>]',
  'nive discard-pending-batch | nive household discard-pending-batch [--scope <id>]',
  'Unlock duration: whole minutes (1m–60m) or 1h.',
  householdUsage,
  changesUsage,
  financeUsage,
  fileImportUsage,
  invoiceBatchUsage,
  ownerRfcUsage,
  merchantUsage,
  paymentReminderUsage,
  'nive telemetry enable|disable|status',
].join('\n');

async function accountEmail(given: string | undefined, cancel: AbortController): Promise<string> {
  if (given !== undefined) {
    return given.trim();
  }

  if (!process.stdin.isTTY) {
    throw new Error('email_required');
  }

  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const interrupt = () => cancel.abort();

  prompt.once('SIGINT', interrupt);
  prompt.once('close', interrupt);

  try {
    const answer = await prompt.question('Account email: ', { signal: cancel.signal });

    return answer.trim();
  } finally {
    prompt.off('close', interrupt);
    prompt.close();
  }
}

function authenticatedAgent(session: AccountSession) {
  const valid = session.authenticated && session.access === 'full' && session.method === 'local-agent';

  return valid ? session.user : null;
}

function maskedEmail(email: string | null): string {
  const parts = email?.match(/^([\p{L}\p{N}])?[^@]*@([^\p{Cc}\p{Cf}\s@]+)$/u);

  return parts ? `${parts[1] ?? ''}***@${parts[2]}` : 'email unavailable';
}

async function login(client: AccountClient, store: AccountCredentials, email: string, signal: AbortSignal) {
  await client.session(signal);

  const approval = await client.requestApproval(email, signal);
  const review = new URL('/en/security/devices/review', approval.reviewOrigin ?? client.origin);

  review.searchParams.set('requestId', approval.requestId);
  output(`Pairing code: ${approval.userCode}`);
  output(`Approve at: ${review.href}`);

  const remaining = Date.parse(approval.expiresAt) - Date.now();

  if (remaining <= 0) {
    output('Sign-in expired.');

    return 1;
  }

  const deadline = AbortSignal.timeout(remaining);
  const waiting = AbortSignal.any([signal, deadline]);

  try {
    const state = await client.waitForApproval(approval, waiting);

    if (state !== 'approved') {
      output(`Sign-in ${state === 'consumed' ? 'unavailable' : state}.`);

      return 1;
    }

    waiting.throwIfAborted();
    const session = await client.consume(approval, waiting);
    const user = authenticatedAgent(session);

    if (!user) {
      throw new Error('invalid_session');
    }

    try {
      await store.save({
        credential: client.sessionCredential,
        accountId: user.id,
        origin: client.origin,
        createdAt: new Date().toISOString(),
      });
    } catch (error) {
      await client.logout(AbortSignal.timeout(2000)).catch(() => undefined);

      throw error;
    }

    output(`Signed in as ${maskedEmail(user.email)}.`);

    return 0;
  } catch (error) {
    if (signal.aborted) {
      await client.cancel(approval.requestId, AbortSignal.timeout(2000)).catch(() => undefined);

      throw error;
    }

    if (deadline.aborted) {
      output('Sign-in expired.');

      return 1;
    }

    throw error;
  }
}

async function useStoredSession(origin: string, store: AccountCredentials, logout: boolean, signal: AbortSignal) {
  const stored = await store.read();

  if (!stored) {
    return undefined;
  }

  if (stored.credential.origin !== origin) {
    throw new Error('origin_mismatch');
  }

  const client = new AccountClient(origin, stored.credential.credential);

  try {
    const session = await client.session(signal);
    const user = authenticatedAgent(session);

    if (session.authenticated && user?.id !== stored.credential.accountId) {
      throw new Error('invalid_session');
    }

    if (user && !logout) {
      return { email: maskedEmail(user.email), since: stored.credential.createdAt };
    }

    if (user) {
      await client.logout(signal);
    }
  } catch (error) {
    if (!(error instanceof AccountHttpError) || error.status !== 401) {
      throw error;
    }
  }

  await store.remove(stored);

  return undefined;
}

async function logoutRuntime(directory: string, origin: string, store: AccountCredentials, signal: AbortSignal) {
  const running = await agentAvailable(directory);

  if (running) {
    await callVault(directory, { kind: 'lock-all' }, signal);
  }

  await useStoredSession(origin, store, true, signal);

  await retireAgent(directory, origin, signal);

  output('Signed out.');

  return 0;
}

function requireInitTerminal(args: string[]): void {
  if (args.some((argument) => argument === '--recovery' || argument.startsWith('--recovery='))) {
    throw new Error('init_recovery_option_removed');
  }

  if (!process.stdout.isTTY) {
    throw new Error('init_terminal_output_required');
  }

  if (!process.stdin.isTTY) {
    throw new Error('terminal_required');
  }
}

function localCommand(args: string[], directory: string, signal: AbortSignal) {
  if (args[0] === 'changes' || (args[0] === 'household' && args[1] === 'changes')) {
    return runChangesCli(args, directory, signal);
  }

  if (args[0] === 'merchant') {
    return runMerchantCommand(args.slice(1), directory, signal);
  }

  if (args[0] === 'household' && args[1] === 'merchant') {
    return runMerchantCommand(args.slice(2), directory, signal, true);
  }

  if (args[0] === 'sat') {
    return args[1] === 'rfc'
      ? runOwnerRfcCommand(args.slice(2), directory, signal)
      : runInvoiceBatchCommand(args.slice(1), directory, signal);
  }

  if (args[0] === 'import' && isFileImportCommand(args.slice(1))) {
    return runFileImportCommand(args.slice(1), directory, signal);
  }

  if (args[0] === 'telemetry') {
    return runTelemetryCommand(args.slice(1), directory, signal);
  }

  return undefined;
}

async function run(cancel: AbortController): Promise<number> {
  const args = process.argv.slice(2);

  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    output(usage);

    return 0;
  }

  if (args[0] === 'init') {
    requireInitTerminal(args);
  }

  const directory = runtimeDirectory();

  const local = localCommand(args, directory, cancel.signal);

  if (local) {
    return local;
  }

  const finish = args[0] === 'init' ? undefined : commandActivity(directory, args);

  try {
    if (args[0] === 'reminders') {
      const code = await runPaymentReminderCommand(args.slice(1), directory, cancel.signal, finish);

      return code;
    }

    if (financeCommands.has(args[0])) {
      const code = await runFinanceCommand(args, directory, cancel.signal, finish);

      return code;
    }

    if (args[0] === 'household' && householdLedgerGroups.has(args[1])) {
      const code = await runHouseholdLedgerCommand(args.slice(1), directory, cancel.signal, finish);

      return code;
    }

    const code = await runAccountOrVault(cancel, directory);

    finish?.(cancel.signal.aborted ? 'cancelled' : commandExitOutcome(code));

    return code;
  } catch (error) {
    finish?.(runtimeErrorOutcome(error, cancel.signal));

    throw error;
  }
}

function commandExitOutcome(code: number): 'success' | 'rejected' {
  return code === 0 ? 'success' : 'rejected';
}

async function runAccountOrVault(cancel: AbortController, directory: string): Promise<number> {
  const { positionals, values } = parseArgs({
    options: {
      email: { type: 'string' },
      recovery: { type: 'string' },
      for: { type: 'string' },
      plan: { type: 'string' },
      request: { type: 'string' },
      scope: { type: 'string' },
      json: { type: 'boolean' },
    },
    allowPositionals: true,
  });
  const [command] = positionals;
  const vault = [
    'init',
    'join',
    'unlock',
    'lock',
    'vault-status',
    'bootstrap',
    'pair',
    'discard-pending-batch',
  ].includes(command);
  const account = ['login', 'status', 'logout'].includes(command);
  const { email, json, ...options } = values;
  const { signal } = cancel;

  if (command === 'household') {
    return runHousehold(positionals, values, directory, signal);
  }

  if (
    positionals.length !== 1 ||
    (!vault && !account) ||
    (email !== undefined && command !== 'login') ||
    (json !== undefined && command !== 'status' && command !== 'vault-status') ||
    (account && Object.values(options).some((value) => value !== undefined))
  ) {
    throw new Error('usage');
  }

  const origin = accountOrigin(process.env['NIVE_WEB_ORIGIN'] ?? defaultWebOrigin);
  const store = await AccountCredentials.open(directory, signal);

  if (vault) {
    return runVaultCommand(command, { ...options, json }, { directory, origin, signal, output });
  }

  return runAccount(command, { email, json }, { directory, origin, store }, cancel);
}

async function runAccount(
  command: string,
  { email, json }: { email?: string; json?: boolean },
  { directory, origin, store }: { directory: string; origin: string; store: AccountCredentials },
  cancel: AbortController,
) {
  const { signal } = cancel;

  if (command === 'logout') {
    return logoutRuntime(directory, origin, store, signal);
  }

  const signedIn = await useStoredSession(origin, store, false, signal);

  if (signedIn) {
    if (!json) {
      output(`Signed in as ${signedIn.email} since ${signedIn.since}.`);
    }

    if (command === 'status') {
      const fields = await accountVaultSpace(directory, signal);

      if (json) {
        output(JSON.stringify({ status: 'signed_in', ...signedIn, ...fields }));
      } else {
        showSpaceWarning(fields, output);
      }
    }

    return 0;
  }

  if (command === 'login') {
    const address = await accountEmail(email, cancel);

    if (!address) {
      throw new Error('email_required');
    }

    return login(new AccountClient(origin), store, address, signal);
  }

  output(json ? JSON.stringify({ status: 'signed_out' }) : 'Signed out.');

  return 0;
}

async function runHousehold(
  positionals: string[],
  {
    scope,
    for: duration,
    json,
    ...other
  }: {
    scope?: string;
    for?: string;
    json?: boolean;
    [key: string]: string | boolean | undefined;
  },
  directory: string,
  signal: AbortSignal,
) {
  if (positionals.length !== 2 || Object.values(other).some((value) => value !== undefined)) {
    throw new Error('usage');
  }

  const origin = accountOrigin(process.env['NIVE_WEB_ORIGIN'] ?? defaultWebOrigin);

  await AccountCredentials.open(directory, signal);

  return runHouseholdCommand(positionals[1], { scope, for: duration, json }, { directory, origin, signal, output });
}

const messages = new Map([
  ...changeErrors,
  ['usage', usage],
  [
    'account_mismatch',
    'This vault belongs to another account or origin. Use the original account and runtime directory.',
  ],
  ['agent_unavailable', 'The vault runtime is unavailable. Check the runtime directory and try again.'],
  ['private_ipc_required', 'The vault runtime requires a private IPC identity file. Check the runtime directory.'],
  ['busy', 'The vault runtime is handling another request. Retry shortly.'],
  ['cancelled', 'Operation cancelled.'],
  ['household_missing', 'No accessible Household vault matches this selection.'],
  ['household_scope_required', 'Several Household vaults match. Pass --scope with the Household scope ID.'],
  ['household_history_limit', 'This Household has more than 64 retained historical key generations.'],
  ['init_resume', 'Initialization is pending. Run nive unlock to resume it.'],
  ['invalid_code', 'Enter the eight-digit code from the browser.'],
  ['invalid_plan', 'The bootstrap plan is invalid. Check the JSON and account references.'],
  ['invalid_duration', 'Use a duration from 1m to 1h.'],
  ['ledger_missing', 'The personal ledger has been deleted from this vault.'],
  ['ledger_not_empty', 'Bootstrap requires an empty ledger.'],
  ['plan_changed', 'The plan changed after review. Approve the updated plan before applying it.'],
  ['locked', 'Vault locked. Run nive unlock in a terminal.'],
  ['login_required', 'Sign in first with nive login.'],
  ['not_enrolled', 'Run nive init or nive join first.'],
  [
    'keychain_unavailable',
    'We could not read the vault item in your OS keychain. Open your keychain and try again, or recover your vault on the web.',
  ],
  ['plan_cleanup_failed', 'The plan was applied. Remove the exported plaintext file.'],
  ['pin-invalid', 'Enter a matching six-digit PIN.'],
  ['ledger_upgrade_required', ledgerUpgradeMessage],
  ['vault_relink_required', vaultRelinkMessage],
  ['corrupt', 'Vault unlock or verification failed. Check the PIN and local vault state.'],
  ['revoked', 'This runtime device was revoked. Run nive join to enroll again.'],
  ['rotation_pending', 'Vault rotation is in progress. Retry when it finishes.'],
  ['sync_conflict', 'The vault changed during sync. Review the current ledger before retrying.'],
  [
    'sync_batch_discarded',
    'A group of changes could not sync and was discarded. Review your synced data before trying again.',
  ],
  ['sync_batch_unknown', 'We couldn’t confirm whether your changes synced. Check your data before trying again.'],
  ['init_recovery_option_removed', 'Run nive init without --recovery. It now uses 12 words and needs no file.'],
  [
    'init_terminal_output_required',
    'Run nive init with output going directly to an interactive terminal to see your 12 words.',
  ],
  ['terminal_required', 'This command requires an interactive terminal.'],
  ['unlock_existing', 'This runtime has a vault enrollment. Run nive unlock.'],
  ['vault_exists', 'This account already has a vault. Run nive join.'],
  ['vault_missing', 'There is no vault to join. Run nive init to create one.'],
  ['email_required', 'Enter an account email in a terminal or pass --email <address>.'],
  ['invalid_origin', 'Set NIVE_WEB_ORIGIN to an HTTPS origin or a loopback HTTP origin.'],
  ['origin_mismatch', 'Set NIVE_WEB_ORIGIN to the origin used to sign in to this runtime.'],
  ['private_path_timeout', privatePathTimeoutMessage],
  [
    'private_directory_required',
    process.platform === 'win32'
      ? 'Use a private runtime directory under Local AppData.'
      : 'The runtime directory must be owned by you with permissions 0700.',
  ],
  ['private_telemetry_required', 'The runtime telemetry preference must be a private file owned by you.'],
  ['private_credential_required', 'The runtime credential must be a regular file owned by you with permissions 0600.'],
]);

const cancel = new AbortController();
const interrupt = () => cancel.abort();

// Socket.IO transport diagnostics include the cookie header.
delete process.env['DEBUG'];

process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
void run(cancel)
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    if (error instanceof ReportedBatchNotice) {
      process.exitCode = cancel.signal.aborted ? 130 : 1;

      return;
    }

    if (cancel.signal.aborted) {
      output('Sign-in cancelled.');
      process.exitCode = 130;

      return;
    }

    const message =
      error instanceof Error ? (messages.get(error.message) ?? financeErrors.get(error.message)) : undefined;

    process.stderr.write(
      `${message ?? 'Nive could not complete the command. Check the origin, connection and runtime directory.'}\n`,
    );
    process.exitCode = 1;
  })
  .finally(() => {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  });
