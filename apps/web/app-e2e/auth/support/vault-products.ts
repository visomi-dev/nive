import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createDatabase } from '@visomi-stack/backend-db';
import { niveVaultProduct, recoveryCopySchema, type VaultWorkspaceKind } from '@visomi-stack/shared-db';
import { encodeBytes, readRecoveryCopy, writeRecoveryText } from '@visomi-stack/web-frontend-db';
import { z } from 'zod';

/* eslint-disable @nx/enforce-module-boundaries -- Only the isolated fixture calls internal vault creation. */
import { Access } from '../../../api/src/access/service';
import { readPrincipal } from '../../../api/src/auth/shared/identity';
import type {} from '../../../api/src/auth/shared/types';
/* eslint-enable @nx/enforce-module-boundaries */

async function productFixtureDatabase() {
  const info = await readFile(join(process.env['E2E_TELEMETRY_DIR']!, 'database.json'), 'utf8');
  const url = new URL(z.object({ url: z.url() }).parse(JSON.parse(info)).url);

  if (url.hostname !== '127.0.0.1' || url.pathname !== '/visomi_auth_test' || url.username !== 'visomi_test') {
    throw new Error('isolated_database_required');
  }

  return createDatabase(url.toString());
}

export async function reserveNiveVault(email: string, kind: VaultWorkspaceKind = 'personal') {
  const database = await productFixtureDatabase();

  try {
    const result = await database.pool.query<{ sid: string; principal: unknown }>(
      `SELECT sid, sess->'passport'->'user' AS principal FROM auth_sessions
       WHERE sess->'passport'->'user'->>'id' = (SELECT id::text FROM auth_users WHERE email = $1)
         AND revoked_at IS NULL AND sess->'passport'->'user'->>'method' <> 'local-agent'
         AND expire > NOW() AND sess->'passport'->'user'->>'level' = 'full'`,
      [email],
    );
    const session = result.rows[0];

    const principal = await (session && readPrincipal(database.db, session.principal));

    if (result.rowCount !== 1 || !session || !principal || !principal.emailVerified) {
      throw new Error('synthetic_full_session_required');
    }

    const workspace = await Access.vault(database.db, true, true).startVault(
      { sessionId: session.sid, principal, productAware: true },
      { kind },
      niveVaultProduct,
    );

    if (workspace?.product !== niveVaultProduct) {
      throw new Error('synthetic_workspace_reservation_required');
    }

    return workspace;
  } finally {
    await database.close();
  }
}

export async function recoveryTextFixture(scopeId: string, words: string, printedProduct: boolean) {
  const database = await productFixtureDatabase();

  try {
    const stored = await database.pool.query<{ copy: unknown }>(
      'SELECT copy FROM vault_recovery_copies WHERE scope_id = $1',
      [scopeId],
    );
    const copy = recoveryCopySchema.parse(stored.rows[0]?.copy);
    const { recipient, signer, membership, origin } = copy;
    const { bytes } = await readRecoveryCopy(copy, { key: recipient.key, ownerId: recipient.ownerId, origin }, words);

    try {
      const { file, passphrase } = await writeRecoveryText(origin, recipient, signer, {
        material: encodeBytes(bytes),
        length: bytes.length,
        pin: membership,
      });
      const text = await file.text();
      const contents = printedProduct
        ? text.replace('\nDomain: ', `\nProduct: ${recipient.key.product}\nDomain: `)
        : text;

      return { file: { name: 'synthetic.txt', mimeType: 'text/plain', buffer: Buffer.from(contents) }, passphrase };
    } finally {
      bytes.fill(0);
    }
  } finally {
    await database.close();
  }
}

export async function vaultEvidence(scopeId: string) {
  const database = await productFixtureDatabase();

  try {
    const { rows } = await database.pool.query(
      `SELECT
        (SELECT count(*) FROM persistence_memberships WHERE user_id IN (
          SELECT user_id FROM persistence_memberships AS member JOIN persistence_scopes AS scope
            ON scope.tenant_id = member.tenant_id WHERE scope.id = $1 AND member.owner
        )) AS workspaces,
        (SELECT count(*) FROM vault_key_challenges WHERE scope_id = $1) AS challenges,
        (SELECT count(*) FROM vault_key_membership WHERE scope_id = $1) AS membership,
        (SELECT count(*) FROM vault_opaque_events WHERE scope_id = $1) AS events,
        (SELECT count(*) FROM vault_backup_staging WHERE scope_id = $1) AS staging`,
      [scopeId],
    );

    return rows[0];
  } finally {
    await database.close();
  }
}
