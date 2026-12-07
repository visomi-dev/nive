import { householdCreatedInviteSchema } from '@nive/household/access';
import { exampleWorkspaceTargetSchema } from '@visomi-stack/shared-db';
import { expect } from 'vitest';

import { fixture } from './persistence';
import { boot, identity, vaultBase } from './vault';

export const inviteEmail = 'synthetic-unregistered@example.test';
export const label = 'Synthetic member';
export const denied = { status: 403, body: { error: 'scope_access_denied' } };
export const unavailable = { status: 404, body: { error: 'household_invite_unavailable' } };

export async function household() {
  const f = await fixture();
  const { owner } = f;
  const created = await owner.call('/vault/workspaces/setup', 'POST', { kind: 'family' });

  expect(created.status).toBe(200);
  const target = exampleWorkspaceTargetSchema.parse(created.body);
  const path = vaultBase(target);
  const access = `${path}/devices/household`;
  const signer = identity();
  const first = await boot({ ...f, target }, signer);

  return { ...f, target, path, access, signer, first };
}
export type Household = Awaited<ReturnType<typeof household>>;
export type Client = Household['owner'];

export async function invite(room: Household, email = inviteEmail, admin = room.owner) {
  const result = await admin.call(`${room.access}/invites`, 'POST', { email, label });

  expect(result.status).toBe(200);
  expect(result.cache).toBe('no-store');

  const { id, secret } = householdCreatedInviteSchema.parse(result.body);
  const path = `${room.access}/invites/${id}`;
  const enroll = (client: Client, step: object) => client.call(`${path}/enrollment`, 'POST', { ...step, secret });

  return { id, secret, path, enroll };
}
