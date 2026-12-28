import { OAuth2Client } from 'google-auth-library';
import { describe, expect, it, vi } from 'vitest';

import { config, current, flow, session, storage, user } from '../../../tests/support/auth-state';
import { authService } from '../../../tests/support/injection';
import { Flows } from '../shared/flows';
import { digest } from '../shared/secrets';

import { Google } from './service';

it('exchanges only a valid claim, sends once on failure, and requires an ID token', async () => {
  const google = authService(Google, storage().db, {
    ...config,
    googleClientId: 'synthetic',
    googleClientSecret: 'synthetic-secret',
  });
  const transport = google['client'].transporter;
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ error: 'synthetic_unavailable' }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({}));
  const claim = {
    id: flow.id,
    redirect: { state: 'synthetic', verifier: 'synthetic-verifier', locale: 'en', entry: 'sign-in', returnTo: null },
    valid: true,
  } as const;

  transport.defaults.fetchImplementation = fetch;

  await expect(google.exchange(session.sid, { ...claim, valid: false }, 'synthetic-code')).rejects.toMatchObject({
    code: 'verification_failed',
  });

  expect(fetch).not.toHaveBeenCalled();
  expect(transport.defaults.timeout).toBe(5000);

  await expect(google.exchange(session.sid, claim, 'synthetic-code')).rejects.toMatchObject({ status: 503 });

  expect(fetch).toHaveBeenCalledOnce();

  await expect(google.exchange(session.sid, claim, 'synthetic-code')).rejects.toMatchObject({
    code: 'verification_failed',
  });

  expect(fetch).toHaveBeenCalledTimes(2);
});

describe('Google configuration and proof races', () => {
  it('disables provider operations without a configured audience', async () => {
    const f = storage();
    const google = authService(Google, f.db, config, [{ provide: Flows, useValue: {} as Flows }]);

    await expect(google.start(session.sid, 'login')).rejects.toMatchObject({ code: 'google_disabled' });

    await expect(google.complete(session.sid, flow.id, 'synthetic', 'en')).rejects.toMatchObject({
      code: 'google_disabled',
    });
  });
  it('rejects non-Google flows and unbound nonces before cryptographic work', async () => {
    for (const pending of [flow, { ...flow, purpose: 'google_login', data: {} }]) {
      const f = storage();
      const proofs = { reserveContinuation: vi.fn().mockResolvedValue(pending) } as unknown as Flows;

      await expect(
        authService(Google, f.db, { ...config, googleClientId: 'synthetic', googleClientSecret: 'synthetic-secret' }, [
          { provide: Flows, useValue: proofs },
        ]).complete(session.sid, flow.id, 'synthetic', 'en'),
      ).rejects.toMatchObject({ code: 'verification_failed' });
    }
  });
  it.each(['synthetic@gmail.com', 'synthetic@example.test'])('rejects a changed nonce for %s', async (email) => {
    const pending = { ...flow, purpose: 'google_login', data: { nonce: 'synthetic' } };
    const proofs = {
      reserveContinuation: vi.fn().mockResolvedValue(pending),
      locked: vi.fn().mockResolvedValue({ ...pending, data: { nonce: 'consumed' } }),
    } as unknown as Flows;
    const verify = vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
      getPayload: () => ({
        iss: 'https://accounts.google.com',
        nonce: 'synthetic',
        sub: 'subject',
        email,
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 60,
      }),
    } as never);

    try {
      await expect(
        authService(
          Google,
          storage().db,
          { ...config, googleClientId: 'synthetic', googleClientSecret: 'synthetic-secret' },
          [{ provide: Flows, useValue: proofs }],
        ).complete(session.sid, flow.id, 'synthetic', 'en'),
      ).rejects.toMatchObject({ code: 'verification_failed' });
    } finally {
      verify.mockRestore();
    }
  });
  it('refuses invalid Google completion records and unlinked reauthentication', async () => {
    const data = { issuer: 'https://accounts.google.com', subject: 'subject', providerEmail: user.email };

    for (const candidate of [
      { ...flow, purpose: 'google_login', data: {} },
      { ...flow, data },
    ]) {
      const proofs = { reserveContinuation: vi.fn().mockResolvedValue(candidate), code: vi.fn() };

      await expect(
        authService(
          Google,
          storage().db,
          { ...config, googleClientId: 'synthetic', googleClientSecret: 'synthetic-secret' },
          [{ provide: Flows, useValue: proofs }],
        ).emailComplete(session.sid, flow.id, '123456'),
      ).rejects.toMatchObject({ code: 'verification_failed' });
    }

    const candidate = { ...flow, purpose: 'google_reauth', data };
    const f = storage([[], [], [], [user], [session]]);
    const proofs = { reserveContinuation: vi.fn().mockResolvedValue(candidate), code: vi.fn() };

    await expect(
      authService(Google, f.db, { ...config, googleClientId: 'synthetic', googleClientSecret: 'synthetic-secret' }, [
        { provide: Flows, useValue: proofs },
      ]).emailComplete(session.sid, flow.id, '123456', current),
    ).rejects.toMatchObject({ code: 'verification_failed' });
  });
});

it.each([
  { proof: 'an SMTP proof', changes: { codeHash: 'requires-email' } },
  { proof: 'existing-account confirmation', changes: { data: { nonce: 'synthetic', googleAccount: {} } } },
])('does not let a provider result skip $proof discovered at the lock', async ({ changes }) => {
  const pending = { ...flow, purpose: 'google_login', data: { nonce: 'synthetic' } };
  const proofs = {
    reserveContinuation: vi.fn().mockResolvedValue(pending),
    locked: vi.fn().mockResolvedValue({ ...pending, ...changes }),
    consume: vi.fn(),
    issue: vi.fn(),
  };
  const f = storage([[], [], [], [user]]);
  const verify = vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
    getPayload: () => ({
      iss: 'https://accounts.google.com',
      nonce: 'synthetic',
      sub: 'subject',
      email: 'synthetic@gmail.com',
      email_verified: true,
      exp: Math.floor(Date.now() / 1000) + 60,
    }),
  } as never);

  try {
    await expect(
      authService(Google, f.db, { ...config, googleClientId: 'synthetic', googleClientSecret: 'synthetic-secret' }, [
        { provide: Flows, useValue: proofs },
      ]).complete(session.sid, flow.id, 'synthetic', 'en'),
    ).rejects.toMatchObject({ code: 'verification_failed' });

    expect(proofs.locked).toHaveBeenCalledExactlyOnceWith(f.tx, session.sid, flow.id, 'google_login');
    expect(proofs.consume).not.toHaveBeenCalled();
    expect(proofs.issue).not.toHaveBeenCalled();
  } finally {
    verify.mockRestore();
  }
});

it.each([true, false])('offers only existing methods after proving Google email (passkey: %s)', async (passkey) => {
  const candidate = {
    ...flow,
    purpose: 'google_login' as const,
    data: { issuer: 'https://accounts.google.com', subject: 'synthetic-subject', providerEmail: user.email },
  };
  const account = { ...user, passwordHash: null, emailVerifiedAt: new Date() };
  const pending = { ...candidate, id: 'synthetic-confirmation', data: { googleAccount: {} } };
  const proofs = {
    reserveContinuation: vi.fn().mockResolvedValue(candidate),
    code: vi.fn(),
    locked: vi.fn().mockResolvedValue(candidate),
    consume: vi.fn(),
    issue: vi.fn().mockResolvedValue({ flow: pending }),
  };
  const database = storage([[], [], [], [account], passkey ? [{ id: 'synthetic-key' }] : []]);
  const google = authService(Google, database.db, config, [{ provide: Flows, useValue: proofs }]);

  await expect(google.emailComplete(session.sid, candidate.id, '123456')).resolves.toEqual({
    pending: {
      flowId: pending.id,
      expiresAt: pending.expiresAt,
      factor: 'account',
      methods: { passkey, password: false },
    },
  });

  expect(proofs.issue).toHaveBeenCalledWith(
    expect.anything(),
    session.sid,
    'google_login',
    expect.objectContaining({ userId: user.id, authVersion: user.authVersion, email: user.email }),
    false,
  );
  expect(proofs.consume).toHaveBeenCalledExactlyOnceWith(expect.anything(), candidate);
});

it.each([true, false])('locks the session once during login finish (active: %s)', async (active) => {
  const code = '123456';
  const candidate = {
    ...flow,
    purpose: 'google_login' as const,
    data: { issuer: 'https://accounts.google.com', subject: 'subject', providerEmail: user.email },
    codeHash: digest(config.secret, flow.id, code),
  };
  const link = { id: 'synthetic-link', userId: user.id, revokedAt: null };
  const rows = [[candidate], [], [], [link], [user], active ? [session] : [], [candidate], [candidate]];
  const f = storage(rows);
  const google = authService(Google, f.db, config);
  const completion = google.emailComplete(session.sid, candidate.id, code);

  if (active) {
    await expect(completion).resolves.toMatchObject({ user: { id: user.id, method: 'google' } });
  } else {
    await expect(completion).rejects.toMatchObject({ code: 'session_expired' });
  }

  expect(f.run).toHaveBeenCalledTimes(active ? 8 : 6);
});

it('binds a recovery email verification requirement to the Google reauthentication flow', async () => {
  const create = vi.fn().mockResolvedValue(flow);
  const google = authService(
    Google,
    storage().db,
    { ...config, googleClientId: 'synthetic', googleClientSecret: 'synthetic-secret' },
    [{ provide: Flows, useValue: { create } }],
  );

  await google.start(session.sid, 'reauth', current, { requireEmail: true });

  expect(create).toHaveBeenCalledWith(
    session.sid,
    'google_reauth',
    expect.objectContaining({
      userId: current.id,
      data: { nonce: expect.any(String), googleRedirect: expect.any(Object), requiredFactor: 'email' },
    }),
  );
});
