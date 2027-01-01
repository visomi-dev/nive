import { createHash } from 'node:crypto';

import { is } from 'drizzle-orm';
import { PgTable, getTableConfig } from 'drizzle-orm/pg-core';

import { inventory, keep, refuse, schema, wipeTables } from './data-operation-storage.mjs';

const tableConfigs = Object.values(schema)
  .filter((value) => is(value, PgTable))
  .map(getTableConfig);
const expectedReferences = tableConfigs
  .flatMap(({ schema: namespace = 'public', name, foreignKeys }) =>
    foreignKeys.map(({ reference, onDelete, onUpdate }) => {
      const { columns, foreignColumns, foreignTable } = reference();
      const target = getTableConfig(foreignTable);

      return JSON.stringify([
        namespace,
        name,
        columns.map(({ name: column }) => column),
        target.schema ?? 'public',
        target.name,
        foreignColumns.map(({ name: column }) => column),
        onDelete ?? 'no action',
        onUpdate ?? 'no action',
      ]);
    }),
  )
  .toSorted();

const inventoryError = 'Database table or foreign-key inventory differs from the supported schema.';
const sessionOwner = "sess->'passport'->'user'->>'id'";
const userSessions = `SELECT sid FROM auth_sessions WHERE ${sessionOwner} = $1::uuid::text`;
const linkedAuth = {
  auth_flows: `user_id = $1 OR email = $2 OR data->>'providerEmail' = $2 OR session_id IN (${userSessions})`,
  auth_device_approvals: `user_id = $1 OR email = $2 OR session_id IN (${userSessions}) OR approver_session_id IN (${userSessions})`,
  auth_challenges: `subject_id = $1 OR email = $2 OR session_id IN (${userSessions})`,
  auth_totp_enrollments: `user_id = $1 OR session_id IN (${userSessions})`,
  auth_credentials: 'user_id = $1',
  notification_payment_reminders: 'user_id = $1',
  notification_push_subscriptions: `user_id = $1 OR session_id IN (${userSessions})`,
  auth_federated_identities: 'user_id = $1',
  auth_recovery_codes: 'user_id = $1',
  vault_household_invites: 'invitee_id = $1 OR email = $2',
};

// Deleting the user cascades through jobs, documents and account-linked balance records.
const linkedData = {
  assistant_jobs: 'user_id = $1',
  assistant_job_steps: 'job_id IN (SELECT id FROM assistant_jobs WHERE user_id = $1)',
  documents: 'user_id = $1',
  assistant_job_documents: 'user_id = $1',
  assistant_balance_accounts: 'user_id = $1',
  assistant_balance_ledger: 'user_id = $1',
};

// Review each new table and relationship before the operator command can use the revised schema.
const tenantTables = {
  persistence_memberships: 'user_id',
  persistence_scopes: null,
  persistence_grants: null,
  persistence_records: null,
  persistence_commands: null,
  cloud_share_links: null,
  vault_key_scopes: null,
  vault_key_membership: null,
  vault_key_devices: 'owner_id',
  vault_key_challenges: 'owner_id',
  vault_recovery_copies: null,
  vault_opaque_streams: null,
  vault_opaque_units: null,
  vault_opaque_events: null,
  vault_opaque_commands: 'user_id',
  vault_sync_publish_proofs: null,
  vault_backup_staging: null,
  vault_backup_reclamation: null,
};
// The in-app delete removes the resource and its data but leaves the tenant root and membership rows.
const tenantData = [
  "SELECT 1 FROM persistence_scopes WHERE tenant_id = m.tenant_id AND kind <> 'tenant'",
  ...[...Object.keys(tenantTables), 'vault_household_invites']
    .filter((table) => table !== 'persistence_scopes' && table !== 'persistence_memberships')
    .map((table) => `SELECT 1 FROM ${table} WHERE tenant_id = m.tenant_id`),
].join(' UNION ALL ');
// The grant fingerprint has no account link. The monthly counters contain global totals only.
const retainedAssistantTables = ['assistant_grant_emails', 'assistant_balance_months'];
const supportedTables = [
  ...Object.keys(tenantTables),
  ...Object.keys(linkedAuth),
  ...Object.keys(linkedData),
  ...retainedAssistantTables,
  'auth_users',
  'auth_sessions',
  'auth_rate_limits',
  'persistence_tenants',
  'site_visit_days',
]
  .map((table) => `public.${table}`)
  .toSorted();
const expectedTables = [...keep, ...supportedTables].toSorted();
const reviewedReferences = '9957ebd46c454a01261b1bf869150507326f77a5612b7d1d3519b005987d3e0a';
const schemaMatches =
  JSON.stringify(supportedTables) === JSON.stringify(wipeTables) &&
  createHash('sha256').update(JSON.stringify(expectedReferences)).digest('hex') === reviewedReferences;

function authArgs(userId, email, condition) {
  return condition.includes('$2') ? [userId, email] : [userId];
}

export async function checkInventory(db, lock) {
  const tables = await inventory(db);
  const names = tables.map(({ namespace, name }) => `${namespace}.${name}`);

  if (
    !schemaMatches ||
    JSON.stringify(names) !== JSON.stringify(expectedTables) ||
    tables.some(({ kind }) => kind !== 'r')
  ) {
    refuse(inventoryError);
  }

  if (lock) {
    // Only source-controlled names enter this statement. This also fences changes to their FK definitions.
    await db.query(`LOCK TABLE ${expectedTables.join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
  }

  const { rows } = await db.query(
    `
    SELECT src_ns.nspname AS source_namespace, src.relname AS source_table,
           dst_ns.nspname AS target_namespace, dst.relname AS target_table,
           array_agg(src_col.attname::text ORDER BY key.ordinality) AS source_columns,
           array_agg(dst_col.attname::text ORDER BY key.ordinality) AS target_columns,
           fk.confdeltype, fk.confupdtype, fk.convalidated
    FROM pg_catalog.pg_constraint fk
    JOIN pg_catalog.pg_class src ON src.oid = fk.conrelid
    JOIN pg_catalog.pg_class dst ON dst.oid = fk.confrelid
    JOIN pg_catalog.pg_namespace src_ns ON src_ns.oid = src.relnamespace
    JOIN pg_catalog.pg_namespace dst_ns ON dst_ns.oid = dst.relnamespace
    CROSS JOIN LATERAL unnest(fk.conkey, fk.confkey) WITH ORDINALITY AS key(source, target, ordinality)
    JOIN pg_catalog.pg_attribute src_col ON src_col.attrelid = src.oid AND src_col.attnum = key.source
    JOIN pg_catalog.pg_attribute dst_col ON dst_col.attrelid = dst.oid AND dst_col.attnum = key.target
    WHERE fk.contype = 'f' AND (src.oid = ANY($1::oid[]) OR dst.oid = ANY($1::oid[]))
    GROUP BY fk.oid, src_ns.nspname, src.relname, dst_ns.nspname, dst.relname
  `,
    [tables.map(({ oid }) => oid)],
  );
  const actions = { a: 'no action', r: 'restrict', c: 'cascade', n: 'set null', d: 'set default' };
  const references = rows
    .map((row) =>
      JSON.stringify([
        row.source_namespace,
        row.source_table,
        row.source_columns,
        row.target_namespace,
        row.target_table,
        row.target_columns,
        actions[row.confdeltype],
        actions[row.confupdtype],
      ]),
    )
    .toSorted();

  const lockedTables = await inventory(db);

  if (
    rows.some(({ convalidated }) => !convalidated) ||
    JSON.stringify(references) !== JSON.stringify(expectedReferences) ||
    JSON.stringify(lockedTables) !== JSON.stringify(tables)
  ) {
    refuse(inventoryError);
  }
}

export async function transaction(db, readOnly, work) {
  await db.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');

  try {
    await db.query("SET LOCAL lock_timeout = '10s'");

    await db.query('SET LOCAL search_path = pg_catalog, public');

    await checkInventory(db, !readOnly);

    const result = await work();

    await db.query('COMMIT');

    return result;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => undefined);

    throw error;
  }
}

export async function findAccount(db, email) {
  const { rows } = await db.query(
    'SELECT id, role FROM auth_users WHERE email = $1 AND email_verified_at IS NOT NULL LIMIT 2',
    [email],
  );

  if (rows.length !== 1) {
    refuse('Exactly one verified account must match the supplied address.');
  }

  return rows[0];
}

export async function lockAccount(db, id) {
  const { rows } = await db.query(
    `SELECT id, role, email IS NULL AND email_verified_at IS NULL AND password_hash IS NULL
        AND NOT deferred_recovery_eligible AS fenced
     FROM auth_users WHERE id = $1 FOR UPDATE`,
    [id],
  );

  return rows[0];
}

export function checkMemberships(role, memberships) {
  if (role === 'admin') {
    refuse('Administrator accounts cannot be closed by this command.');
  }

  for (const member of memberships.filter(({ empty_household }) => !empty_household)) {
    if (member.vault_kind === 'family' && !member.revoked_at && member.other_active) {
      refuse(
        member.owner
          ? 'Delete the Household in the app as its owner before closing the account.'
          : 'Have the Household owner or a co-admin remove this member in the app before closing the account.',
      );
    }

    if (member.vault_kind === 'family' && !member.owner && member.revoked_at) {
      continue;
    }

    if (!member.owner || member.revoked_at || member.other_members) {
      refuse(
        member.vault_kind === 'family' && member.owner
          ? 'This Household has former members. Its owner must delete it in the app before closing the account.'
          : 'Account closure refused because the workspace has another owner or membership history.',
      );
    }
  }
}

export async function planAccount(db, { id, role }) {
  checkMemberships(role, []);

  const { rows: memberships } = await db.query(
    `
    SELECT m.tenant_id, m.owner, m.revoked_at, t.vault_kind,
      t.policy_hash LIKE 'vault-migration:%' AS migration_retained,
      t.vault_kind = 'family' AND NOT EXISTS (${tenantData}) AS empty_household,
      EXISTS (SELECT FROM persistence_memberships other
        WHERE other.tenant_id = m.tenant_id AND other.user_id <> m.user_id) AS other_members,
      EXISTS (SELECT FROM persistence_memberships other
        WHERE other.tenant_id = m.tenant_id AND other.user_id <> m.user_id AND other.revoked_at IS NULL) AS other_active
    FROM persistence_memberships m
    JOIN persistence_tenants t ON t.id = m.tenant_id
    WHERE m.user_id = $1
    ORDER BY m.tenant_id
  `,
    [id],
  );

  if (memberships.some(({ migration_retained }) => migration_retained)) {
    refuse('Account closure is paused while vault migration data is retained.');
  }

  checkMemberships(role, memberships);

  const tenants = memberships.filter(({ owner }) => owner).map(({ tenant_id }) => tenant_id);
  const { rows: scopes } = await db.query(
    'SELECT id FROM persistence_scopes WHERE tenant_id = ANY($1::uuid[]) ORDER BY id',
    [tenants],
  );
  const {
    rows: [checks],
  } = await db.query(
    `
    SELECT
      EXISTS (SELECT FROM vault_backup_staging
        WHERE tenant_id = ANY($2::uuid[]) AND expires_at > clock_timestamp()) AS live_staging,
      EXISTS (SELECT FROM vault_backup_staging
        WHERE owner_id = $1 AND tenant_id <> ALL($2::uuid[])) AS shared_staging,
      EXISTS (SELECT FROM vault_key_devices WHERE owner_id = $1
        AND tenant_id <> ALL($2::uuid[]) AND revoked_at IS NULL) AS outside_device,
      EXISTS (SELECT FROM persistence_records WHERE owner_id = $1
        AND tenant_id <> ALL($2::uuid[])) AS outside_record,
      EXISTS (
        SELECT FROM vault_key_membership WHERE tenant_id = ANY($2::uuid[]) AND (
          record->'payload'->>'ownerId' <> $1::uuid::text OR record->'payload'->'change'->'proof'->>'ownerId' <> $1::uuid::text
        )
        UNION ALL
        SELECT FROM vault_opaque_commands WHERE tenant_id = ANY($2::uuid[]) AND user_id <> $1
        UNION ALL
        SELECT FROM persistence_records WHERE tenant_id = ANY($2::uuid[]) AND owner_id <> $1
      ) AS other_history
  `,
    [id, tenants],
  );

  if (checks.live_staging) {
    refuse('An upload reservation is still active. Repeat later.');
  }

  if (checks.shared_staging) {
    refuse('A Household upload reservation remains. Repeat after the Household owner runs vault maintenance.');
  }

  if (checks.outside_device || checks.outside_record) {
    refuse('Account closure refused because another workspace still has account access or an owned record.');
  }

  if (checks.other_history) {
    refuse(
      'A workspace has history from another account. Its owner must delete it in the app before closing the account.',
    );
  }

  return { tenants, scopes: scopes.map(({ id: scopeId }) => scopeId) };
}

export async function countAccountRows(db, id, email, { tenants }) {
  const counts = [];
  const {
    rows: [{ count }],
  } = await db.query('SELECT count(*) FROM auth_users WHERE id = $1', [id]);

  counts.push(['public.auth_users', count]);

  for (const [table, condition] of Object.entries({ ...linkedAuth, ...linkedData })) {
    const invitations = table === 'vault_household_invites';
    const filter = invitations ? `(${condition}) OR tenant_id = ANY($3::uuid[])` : condition;
    const args = invitations ? [id, email, tenants] : authArgs(id, email, condition);
    const {
      rows: [row],
    } = await db.query(`SELECT count(*) FROM ${table} WHERE ${filter}`, args);

    counts.push([`public.${table}`, row.count]);
  }

  const {
    rows: [sessions],
  } = await db.query(`SELECT count(*) FROM auth_sessions WHERE ${sessionOwner} = $1::uuid::text`, [id]);

  counts.push(['public.auth_sessions', sessions.count]);

  for (const [name, linked] of Object.entries(tenantTables)) {
    const condition = linked ? ` OR ${linked} = $2` : '';
    const {
      rows: [row],
    } = await db.query(
      `SELECT count(*) FROM ${name} WHERE tenant_id = ANY($1::uuid[])${condition}`,
      linked ? [tenants, id] : [tenants],
    );

    counts.push([`public.${name}`, row.count]);
  }

  counts.push(['public.persistence_tenants', String(tenants.length)]);

  return counts.toSorted(([a], [b]) => a.localeCompare(b));
}

export async function fenceAccount(db, id, { scopes }) {
  await db.query(
    `
    UPDATE auth_users SET auth_version = auth_version + 1, email = NULL, email_verified_at = NULL,
      password_hash = NULL, deferred_recovery_eligible = false WHERE id = $1
  `,
    [id],
  );

  // Expire sessions without erasing their account binding before the final transaction removes them.
  await db.query(
    `
    UPDATE auth_sessions SET expire = now()
    WHERE ${sessionOwner} = $1::uuid::text AND expire > now() AND revoked_at IS NULL
  `,
    [id],
  );

  await db.query('UPDATE auth_credentials SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [id]);

  await db.query('UPDATE auth_federated_identities SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [
    id,
  ]);

  await db.query(
    "UPDATE auth_device_approvals SET status = 'cancelled' WHERE user_id = $1 AND status IN ('pending', 'approved')",
    [id],
  );

  await db.query('UPDATE persistence_scopes SET deleting_backup = true WHERE id = ANY($1::uuid[])', [scopes]);

  await db.query(
    `
    UPDATE vault_key_devices SET revoked_at = now()
    WHERE owner_id = $1 AND scope_id = ANY($2::uuid[]) AND revoked_at IS NULL AND local_agent
  `,
    [id, scopes],
  );
}

export async function deleteAccount(db, id, email, { tenants }) {
  const { rows: touchedSessions } = await db.query(
    `
    SELECT sid FROM auth_sessions WHERE ${sessionOwner} = $1::uuid::text
    UNION SELECT session_id FROM auth_flows WHERE ${linkedAuth.auth_flows}
    UNION SELECT session_id FROM auth_device_approvals WHERE ${linkedAuth.auth_device_approvals}
    UNION SELECT approver_session_id FROM auth_device_approvals WHERE ${linkedAuth.auth_device_approvals}
    UNION SELECT session_id FROM auth_challenges WHERE ${linkedAuth.auth_challenges}
    UNION SELECT session_id FROM auth_totp_enrollments WHERE ${linkedAuth.auth_totp_enrollments}
  `,
    [id, email],
  );

  for (const [table, condition] of Object.entries(linkedAuth)) {
    await db.query(`DELETE FROM ${table} WHERE ${condition}`, authArgs(id, email, condition));
  }

  // An authenticated session for a different account can hold an invitation or sign-in attempt for this address.
  await db.query(
    `
    DELETE FROM auth_sessions s WHERE s.sid = ANY($2::text[])
      AND (${sessionOwner} = $1::uuid::text OR ${sessionOwner} IS NULL)
      AND NOT EXISTS (SELECT FROM auth_flows WHERE session_id = s.sid)
      AND NOT EXISTS (SELECT FROM auth_device_approvals WHERE session_id = s.sid OR approver_session_id = s.sid)
      AND NOT EXISTS (SELECT FROM auth_challenges WHERE session_id = s.sid)
      AND NOT EXISTS (SELECT FROM auth_totp_enrollments WHERE session_id = s.sid)
  `,
    [id, touchedSessions.map(({ sid }) => sid)],
  );

  // Only unsigned receipts belong to the former member. The Household's encrypted records and signed log survive.
  await db.query('DELETE FROM vault_opaque_commands WHERE user_id = $1', [id]);

  await db.query('DELETE FROM vault_backup_staging WHERE tenant_id = ANY($1::uuid[])', [tenants]);

  await db.query('DELETE FROM public.persistence_tenants WHERE id = ANY($1::uuid[])', [tenants]);

  await db.query('DELETE FROM public.auth_users WHERE id = $1', [id]);
}

export async function checkDeletedScopes(db, { tenants, scopes }) {
  const {
    rows: [row],
  } = await db.query(
    `
    SELECT EXISTS (SELECT FROM persistence_tenants WHERE id = ANY($1::uuid[]))
        OR EXISTS (SELECT FROM persistence_scopes WHERE id = ANY($2::uuid[])) AS occupied
  `,
    [tenants, scopes],
  );

  if (row.occupied) {
    refuse('Closure recovery refused because a saved workspace or scope is still in use.');
  }
}
