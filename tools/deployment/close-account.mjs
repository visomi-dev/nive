import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import {
  checkDeletedScopes,
  countAccountRows,
  deleteAccount,
  fenceAccount,
  findAccount,
  lockAccount,
  planAccount,
  transaction,
} from './close-account-db.mjs';
import {
  connectBackup,
  connectPostgres,
  readTargets,
  refuse,
  schema,
  StorageError,
  verifyUnversioned,
} from './data-operation-storage.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const confirmationError = 'Closure requires --apply and the exact --confirm token from dry-run.';
const addressError = 'Supply one valid email address on stdin.';
const journalError = 'Closure retry state is invalid or does not match the supplied address.';
const digest = (value) => createHash('sha256').update(value).digest('hex');

export function closeToken({ pg, s3, bucket }, account) {
  return `CLOSE ${pg.host}${pg.pathname} ${s3.origin}/${bucket} ${account}`;
}

export function closeArgs(args, targets) {
  let values;

  try {
    ({ values } = parseArgs({
      args,
      options: { apply: { type: 'boolean' }, confirm: { type: 'string', multiple: true } },
    }));
  } catch {
    refuse(confirmationError);
  }

  if (!values.apply && !values.confirm) {
    return undefined;
  }

  const token = values.confirm?.[0];
  const id = token?.split(' ').at(-1);

  if (!values.apply || values.confirm?.length !== 1 || !uuid.test(id ?? '') || closeToken(targets, id) !== token) {
    refuse(confirmationError);
  }

  return id;
}

export function closeEmail(input) {
  // Match the application's normalization. Accept one terminal newline from stdin.
  const line = input.replace(/\r?\n$/, '');
  const email = line.trim().toLowerCase();

  if (
    email.length > 254 ||
    [...line].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) ||
    !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u.test(email)
  ) {
    refuse(addressError);
  }

  return email;
}

async function readEmail(input = process.stdin) {
  if (input.isTTY) {
    refuse(addressError);
  }

  let value = '';

  input.setEncoding('utf8');

  for await (const chunk of input) {
    value += chunk;

    if (value.length > 1024) {
      refuse(addressError);
    }
  }

  return closeEmail(value);
}

const addressBinding = (email, nonce) => digest(JSON.stringify([nonce, email]));

async function readJournal(path, id, email) {
  let state;

  try {
    const info = await lstat(path);

    if (!info.isFile() || info.mode & 0o077 || info.uid !== process.getuid()) {
      refuse(journalError);
    }

    const saved = await readFile(path, 'utf8');

    state = JSON.parse(saved);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return undefined;
    }

    refuse(journalError);
  }

  if (
    state?.account !== id ||
    typeof state.nonce !== 'string' ||
    !uuid.test(state.nonce) ||
    state.binding !== addressBinding(email, state.nonce) ||
    typeof state.ready !== 'boolean' ||
    [state.tenants, state.scopes].some(
      (ids) => !(Array.isArray(ids) && ids.every((entry) => typeof entry === 'string' && uuid.test(entry))),
    )
  ) {
    refuse(journalError);
  }

  return state;
}

async function writeJournal(directory, path, state, replace) {
  await mkdir(directory, { recursive: true, mode: 0o700 });

  const directoryInfo = await lstat(directory);

  if (!directoryInfo.isDirectory() || directoryInfo.mode & 0o077 || directoryInfo.uid !== process.getuid()) {
    refuse('Closure retry state requires a private directory owned by the operator.');
  }

  const temporary = join(directory, randomUUID());
  const file = await open(temporary, 'wx', 0o600);

  try {
    try {
      await file.writeFile(JSON.stringify(state));

      await file.sync();
    } finally {
      await file.close();
    }

    if (replace) {
      await rename(temporary, path);
    } else {
      await link(temporary, path);
    }

    const parent = await open(directory, 'r');

    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

function samePlan(state, { tenants, scopes }) {
  if (JSON.stringify([tenants, scopes]) !== JSON.stringify([state.tenants, state.scopes])) {
    refuse('The account workspace or scope inventory changed. Closure stopped.');
  }
}

async function checkAddress(db, email, id) {
  const { rowCount } = await db.query(
    'SELECT 1 FROM auth_users WHERE email = $1 AND id <> $2 AND email_verified_at IS NOT NULL',
    [email, id],
  );

  if (rowCount) {
    refuse('The address now belongs to another account. Closure stopped.');
  }
}

async function keysUnder(objects, prefixes) {
  const keys = [];

  for (const prefix of prefixes) {
    for await (const entry of objects.listObjects({ prefix })) {
      if (typeof entry.key !== 'string' || !entry.key.startsWith(prefix)) {
        refuse('Object storage returned a key outside an account storage prefix.');
      }

      keys.push(entry.key);
    }
  }

  return keys;
}

export function backupKeys(objects, scopes) {
  return keysUnder(
    objects,
    scopes.map((id) => `vault-backups/${id}/`),
  );
}

export function documentKeys(objects, accountId) {
  return keysUnder(objects, [`${schema.documentPrefix}${accountId}/`]);
}

async function deleteKeys(objects, findKeys) {
  let deleted = 0;

  for (let pass = 0; pass < 3; pass++) {
    const keys = await findKeys();

    if (!keys.length) {
      return deleted;
    }

    for (const key of keys) {
      await objects.deleteObject(key);

      deleted++;
    }
  }

  const remaining = await findKeys();

  if (remaining.length) {
    refuse('Account objects are still arriving. Keep writers stopped and repeat the closure.');
  }

  return deleted;
}

async function dryRun(db, objects, email, targets, emit) {
  const plan = await transaction(db, true, async () => {
    const account = await findAccount(db, email);
    const workspaces = await planAccount(db, account);
    const counts = await countAccountRows(db, account.id, email, workspaces);

    return { account, workspaces, counts };
  });
  const objectsFound = await backupKeys(objects, plan.workspaces.scopes);
  const documentsFound = await documentKeys(objects, plan.account.id);

  emit('Dry-run. Storage is read-only.');
  emit(`Account: ${plan.account.id}`);

  for (const [table, count] of plan.counts) {
    emit(`${table}: ${count} rows`);
  }

  emit(`Account backup objects: ${objectsFound.length}`);
  emit(`Account document objects: ${documentsFound.length}`);
  emit(`Confirmation token: ${closeToken(targets, plan.account.id)}`);
}

async function applyClosure(db, objects, { id, email, targets, directory, emit, afterStage }) {
  await db.query("SET lock_timeout = '10s'");

  // Held for the lifetime of this connection, including the object-store calls.
  await db.query("SELECT pg_advisory_lock(hashtextextended('close-account:' || $1, 0))", [id]);

  await db.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [email]);

  const path = join(directory, `${digest(closeToken(targets, id))}.json`);
  let state = await readJournal(path, id, email);

  const fenced = await transaction(db, false, async () => {
    const account = await lockAccount(db, id);

    if (!account && state?.ready) {
      await checkDeletedScopes(db, state);

      return false;
    }

    if (account?.fenced && state) {
      await checkAddress(db, email, id);
    } else {
      const matched = await findAccount(db, email);

      if (matched.id !== id) {
        refuse(confirmationError);
      }
    }

    const plan = await planAccount(db, account);

    if (state) {
      samePlan(state, plan);
    } else {
      // Validate all listed prefixes before committing a change in Postgres.
      await backupKeys(objects, plan.scopes);

      await documentKeys(objects, id);

      const nonce = randomUUID();

      state = { account: id, ...plan, nonce, binding: addressBinding(email, nonce), ready: false };

      await writeJournal(directory, path, state, false);
    }

    if (!account.fenced) {
      await fenceAccount(db, id, plan);
    }

    return true;
  });

  emit(`Account: ${id}`);

  if (fenced) {
    emit('Account access stopped.');

    await afterStage('access');

    const deleted = await deleteKeys(objects, () => backupKeys(objects, state.scopes));
    const deletedDocuments = await deleteKeys(objects, () => documentKeys(objects, id));

    emit(`Account backup objects deleted: ${deleted}`);
    emit(`Account document objects deleted: ${deletedDocuments}`);

    await afterStage('backups');

    if (!state.ready) {
      state.ready = true;

      await writeJournal(directory, path, state, true);
    }

    await transaction(db, false, async () => {
      const account = await lockAccount(db, id);

      if (!account?.fenced) {
        refuse('Account access state changed. Closure stopped.');
      }

      await checkAddress(db, email, id);

      const plan = await planAccount(db, account);

      samePlan(state, plan);

      const { rowCount } = await db.query(
        'SELECT 1 FROM persistence_scopes WHERE id = ANY($1::uuid[]) AND NOT deleting_backup',
        [state.scopes],
      );

      if (rowCount) {
        refuse('A workspace is no longer marked for deletion. Closure stopped.');
      }

      await deleteAccount(db, id, email, state);

      await checkDeletedScopes(db, state);
    });

    emit('Account and owned workspaces deleted from Postgres.');

    await afterStage('database');
  }

  const late = await deleteKeys(objects, () => backupKeys(objects, state.scopes));
  const lateDocuments = await deleteKeys(objects, () => documentKeys(objects, id));

  emit(`Late account backup objects deleted: ${late}`);
  emit(`Late account document objects deleted: ${lateDocuments}`);

  await afterStage('late-backups');

  await unlink(path);

  emit('Account closure complete.');
}

export async function closeAccount(
  args,
  environment,
  email,
  {
    emit = console.log,
    afterStage = () => undefined,
    directory = resolve(environment.CLOSE_ACCOUNT_STATE_DIR ?? 'tmp/close-account'),
  } = {},
) {
  const targets = readTargets(environment);
  const id = closeArgs(args, targets);
  const objects = connectBackup(targets, environment);
  const pool = connectPostgres(targets);

  pool.on('error', () => undefined);

  try {
    await verifyUnversioned(objects, environment.NODE_ENV === 'production');

    const db = await pool.connect();

    try {
      if (id) {
        await applyClosure(db, objects, { id, email, targets, directory, emit, afterStage });
      } else {
        await dryRun(db, objects, email, targets, emit);
      }
    } finally {
      // Destroy the connection so its session advisory locks are released immediately.
      db.release(true);
    }
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void readEmail()
    .then((email) => closeAccount(process.argv.slice(2), process.env, email))
    .catch((error) => {
      process.stderr.write(
        `${error instanceof StorageError ? error.message : 'Closure stopped. Repeat with the same settings after checking the storage services.'}\n`,
      );
      process.exitCode = 1;
    });
}
