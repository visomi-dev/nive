import { authSchema, type BackupObjects } from '@visomi-stack/backend-db';
import {
  exampleWorkspaceTargetSchema,
  runtimePaymentBody,
  runtimePaymentPath,
  runtimePaymentVersion,
  type RuntimePaymentCommand,
} from '@visomi-stack/shared-db';
import { sql } from 'drizzle-orm';
import { expect } from 'vitest';

import type { authenticationFixture } from './auth';
import { authorize, bootstrapBody, identity, prove, signedPull, vaultBase } from './vault';

type Fixture = ReturnType<typeof authenticationFixture>;
type Account = Awaited<ReturnType<Fixture['signup']>>;

async function unexpectedBackupRequest(): Promise<never> {
  throw new Error('unexpected_test_backup_request');
}

export const reminderBackupObjects: BackupObjects = {
  put: unexpectedBackupRequest,
  get: unexpectedBackupRequest,
  delete: unexpectedBackupRequest,
  close: () => undefined,
};

export async function reminderRuntime(fixture: Fixture, { browser, email }: Account) {
  const runtime = await fixture.client();
  const approval = await runtime.call('POST', '/device-approval/request', { email, kind: 'local-agent' });
  const { requestId, userCode } = approval.data;
  const proof = await fixture.prove(
    browser,
    { action: 'approve-device', target: { requestId, kind: 'local-agent' } },
    email,
  );

  expect(approval.status).toBe(201);

  await expect(browser.call('POST', '/device-approval/approve', { requestId, userCode, proof })).resolves.toMatchObject(
    {
      status: 204,
    },
  );

  await expect(runtime.call('POST', '/device-approval/consume', { requestId, userCode })).resolves.toMatchObject({
    status: 200,
    data: { method: 'local-agent', access: 'full' },
  });

  const [stored] = await fixture.db
    .select()
    .from(authSchema.sessions)
    .where(sql`${authSchema.sessions.sess}->>'csrf' = ${runtime.csrf}`);
  const sessionId = stored.sid;
  const setup = await runtime.call('POST', '/vault/workspaces/setup', {});
  const target = exampleWorkspaceTargetSchema.parse(setup.data);
  const base = vaultBase(target);
  const device = identity();
  const enrollment = await runtime.call('POST', `${base}/devices/request`, { deviceId: device.id, keys: device.keys });
  const enrolled = prove(device, enrollment.data);
  const bootstrap = await bootstrapBody(device, enrolled);

  await expect(runtime.call('POST', `${base}/devices/bootstrap`, bootstrap)).resolves.toMatchObject({ status: 200 });

  const path = `${base}${runtimePaymentPath}`;
  const signed = (command: RuntimePaymentCommand, csrf = runtime.csrf) => ({
    version: runtimePaymentVersion,
    command,
    authorization: authorize(device, enrolled.key, 1, 'sync', {
      body: runtimePaymentBody(runtimePaymentVersion, command, csrf),
    }),
  });

  return {
    runtime,
    sessionId,
    path,
    target,
    deviceId: device.id,
    signed,
    recognize: () => runtime.call('POST', `${base}/sync/pull`, signedPull(runtime.csrf, device, enrolled.key)),
    call: (command: RuntimePaymentCommand) => runtime.call('POST', path, signed(command)),
  };
}
