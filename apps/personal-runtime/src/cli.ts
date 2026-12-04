import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';

import { accountOrigin, AccountClient, AccountHttpError, type AccountSession } from './account-client';
import { AccountCredentials } from './account-credential';

const output = (message: string) => process.stdout.write(`${message}\n`);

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
  const review = new URL('/app/en/security/devices/review', client.origin);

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
    return false;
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
      output(`Signed in as ${maskedEmail(user.email)} since ${stored.credential.createdAt}.`);

      return true;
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

  return false;
}

async function run(cancel: AbortController): Promise<number> {
  const { positionals, values } = parseArgs({
    options: { email: { type: 'string' } },
    allowPositionals: true,
  });
  const [command] = positionals;

  if (
    positionals.length !== 1 ||
    !['login', 'status', 'logout'].includes(command) ||
    (values.email !== undefined && command !== 'login')
  ) {
    throw new Error('usage');
  }

  const { signal } = cancel;
  const origin = accountOrigin(process.env['NIVE_WEB_ORIGIN'] ?? 'http://localhost:8080');
  const store = await AccountCredentials.open(process.env['NIVE_RUNTIME_DIR'] ?? join(homedir(), '.nive-runtime'));
  const signedIn = await useStoredSession(origin, store, command === 'logout', signal);

  if (signedIn) {
    return 0;
  }

  if (command === 'login') {
    const email = await accountEmail(values.email, cancel);

    if (!email) {
      throw new Error('email_required');
    }

    return login(new AccountClient(origin), store, email, signal);
  }

  output('Signed out.');

  return 0;
}

const messages = new Map([
  ['usage', 'Usage: nive login [--email <address>] | nive status | nive logout'],
  ['email_required', 'Enter an account email in a terminal or pass --email <address>.'],
  ['invalid_origin', 'Set NIVE_WEB_ORIGIN to an HTTPS origin or a loopback HTTP origin.'],
  ['origin_mismatch', 'Set NIVE_WEB_ORIGIN to the origin used to sign in to this runtime.'],
  ['private_directory_required', 'The runtime directory must be owned by you with permissions 0700.'],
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
    if (cancel.signal.aborted) {
      output('Sign-in cancelled.');
      process.exitCode = 130;

      return;
    }

    const message = error instanceof Error ? messages.get(error.message) : undefined;

    process.stderr.write(
      `${message ?? 'Nive could not complete the account command. Check the origin, connection and runtime directory.'}\n`,
    );
    process.exitCode = 1;
  })
  .finally(() => {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  });
