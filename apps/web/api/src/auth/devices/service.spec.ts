import { REALTIME_PUBLISHER } from '@visomi-stack/backend-shared';
import { describe, expect, it, vi } from 'vitest';

import { config, current, flow, granted, session, storage, user } from '../../../tests/support/auth-state';
import { authService } from '../../../tests/support/injection';
import { Recovery, completeEnrollment } from '../recovery/service';
import { Flows, type Flow } from '../shared/flows';
import { digest } from '../shared/secrets';
import { Factors } from '../totp/service';

import { Devices, validateApproval } from './service';

describe('device approval revocation and races', () => {
  const request = {
    id: flow.id,
    sessionId: session.sid,
    email: user.email,
    userId: user.id,
    approverSessionId: 'approver',
    approver: { method: 'password', version: 1, authenticatedAt: Date.now() },
    status: 'approved',
    codeHash: digest(config.secret, `device:${flow.id}`, '123456'),
    expiresAt: flow.expiresAt,
  };

  it.each([
    ['pending', 'expired'],
    ['approved', 'expired'],
    ['consumed', 'consumed'],
    ['denied', 'denied'],
  ])('reports an elapsed %s approval as %s in review', async (status, expected) => {
    const f = storage([[user], [session], [{ ...request, kind: 'local-agent', status, expiresAt: new Date(0) }]]);
    const devices = authService(Devices, f.db, config);

    await expect(devices.review('approver', current, flow.id)).resolves.toMatchObject({
      status: expected,
      kind: 'local-agent',
    });
  });

  it('consumes an agent approval without creating an enrollment grant', async () => {
    const agentRequest = { ...request, kind: 'local-agent' };
    const f = storage([[agentRequest], [user], [session], [agentRequest], [session], [agentRequest]]);
    const devices = authService(Devices, f.db, config);

    const agent = await devices.consume(session.sid, flow.id, '123456', 'local-agent');

    expect(agent).toMatchObject({
      id: user.id,
      method: 'local-agent',
      level: 'full',
      methodId: undefined,
    });
    expect(agent.grantId).toBeUndefined();
    expect(f.run).toHaveBeenCalledTimes(6);
  });

  it('publishes after a successful write and preserves the result if delivery fails', async () => {
    const f = storage([[session], [], [session], [request]]);
    const changed = vi.fn().mockRejectedValue(new Error('synthetic_delivery_failure'));
    const devices = authService(Devices, f.db, config, [
      { provide: Flows, useValue: {} as Flows },
      { provide: REALTIME_PUBLISHER, useValue: { notifyDeviceApproval: changed } },
    ]);

    await expect(devices.cancel(session.sid, flow.id)).rejects.toMatchObject({ code: 'verification_failed' });

    expect(changed).not.toHaveBeenCalled();

    await devices.cancel(session.sid, flow.id);

    expect(changed).toHaveBeenCalledExactlyOnceWith(flow.id);
  });

  it('rejects missing, revoked and stale approval authorities', async () => {
    for (const candidate of [
      undefined,
      { ...request, approver: null },
      { ...request, status: 'denied' },
      { ...request, approver: { ...request.approver, version: 2 } },
    ]) {
      const f = storage([candidate ? [candidate] : []]);

      await expect(validateApproval(f.tx, flow.id, user.id, 1)).rejects.toMatchObject({ code: 'verification_failed' });
    }
    const gone = storage([[request], []]);

    await expect(validateApproval(gone.tx, flow.id, user.id, 1)).rejects.toMatchObject({ code: 'verification_failed' });

    const revoked = storage([
      [{ ...request, approver: { ...request.approver, method: 'google', methodId: 'revoked' } }],
      [session],
      [],
    ]);

    await expect(validateApproval(revoked.tx, flow.id, user.id, 1)).rejects.toMatchObject({
      code: 'verification_failed',
    });
  });
  it('rejects wrong pairing codes, mismatched owners and races with a previous decision', async () => {
    const proofs = {} as Flows;

    for (const result of [[], [{ ...request, codeHash: 'different' }]]) {
      const f = storage([result]);

      await expect(
        authService(Devices, f.db, config, [{ provide: Flows, useValue: { limit: vi.fn() } }]).decide(
          'approver',
          current,
          flow.id,
          true,
          '123456',
        ),
      ).rejects.toMatchObject({ code: 'verification_failed' });
    }
    const mismatch = storage([[request], [{ ...user, email: 'other@example.test' }], [session]]);

    await expect(
      authService(Devices, mismatch.db, config, [{ provide: Flows, useValue: { limit: vi.fn() } }]).decide(
        'approver',
        current,
        flow.id,
        true,
        '123456',
      ),
    ).rejects.toMatchObject({ code: 'verification_failed' });

    const raced = storage([[request], [user], [session], []]);

    await expect(
      authService(Devices, raced.db, config, [{ provide: Flows, useValue: { limit: vi.fn() } }]).decide(
        'approver',
        current,
        flow.id,
        true,
        '123456',
      ),
    ).rejects.toMatchObject({ code: 'verification_failed' });

    const cancelled = storage([[session], []]);

    await expect(
      authService(Devices, cancelled.db, config, [{ provide: Flows, useValue: proofs }]).cancel(session.sid, flow.id),
    ).rejects.toMatchObject({
      code: 'verification_failed',
    });
  });
  it('rejects another reviewer, a deleted user and an already consumed approval', async () => {
    const missing = storage([[user], [session], []]);

    await expect(
      authService(Devices, missing.db, config, [{ provide: Flows, useValue: {} as Flows }]).review(
        'approver',
        current,
        flow.id,
      ),
    ).rejects.toMatchObject({ code: 'verification_failed' });

    const self = storage([[user], [session], [request]]);

    await expect(
      authService(Devices, self.db, config, [{ provide: Flows, useValue: {} as Flows }]).review(
        session.sid,
        current,
        flow.id,
      ),
    ).rejects.toMatchObject({ code: 'verification_failed' });

    const gone = storage([[request], [], [session]]);

    await expect(
      authService(Devices, gone.db, config, [{ provide: Flows, useValue: {} as Flows }]).consume(
        session.sid,
        flow.id,
        '123456',
      ),
    ).rejects.toMatchObject({ code: 'verification_failed' });

    const race = storage([[request], [user], [session], [request], [session], []]);

    await expect(
      authService(Devices, race.db, config, [{ provide: Flows, useValue: {} as Flows }]).consume(
        session.sid,
        flow.id,
        '123456',
      ),
    ).rejects.toMatchObject({ code: 'verification_failed' });
  });
});

describe('restricted enrollment guards', () => {
  it.each([{ userId: 'other' }, { authVersion: 2 }, { data: {} }, { purpose: 'recovery' }])(
    'rejects enrollment with invalid authority %j',
    async (change) => {
      const f = storage();

      await expect(
        completeEnrollment(f.tx, user, { ...flow, ...change } as Flow, session.sid, {
          method: 'passkey',
          methodId: 'key',
          config,
        }),
      ).rejects.toMatchObject({ code: 'verification_failed' });
    },
  );
  it('does not move a missing or already invalidated grant into a new session', async () => {
    const f = storage([[session], []]);
    const recovery = authService(Recovery, f.db, config, [
      { provide: Flows, useValue: {} as Flows },
      { provide: Factors, useValue: {} as Factors },
    ]);

    await expect(recovery.bindGrant('previous', session.sid, current)).resolves.toBeUndefined();

    await expect(recovery.bindGrant('previous', session.sid, granted)).rejects.toMatchObject({
      code: 'verification_failed',
    });

    await expect(recovery.password(session.sid, current, 'Synthetic password 42!', 'en')).rejects.toMatchObject({
      code: 'verification_failed',
    });
  });
});
