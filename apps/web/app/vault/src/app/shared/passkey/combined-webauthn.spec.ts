import { TestBed } from '@angular/core/testing';
import { Session } from '@nive/web-angular/auth/session/session';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { describe, expect, it, vi } from 'vitest';

import { evaluateVaultPasskey } from '../vault/unlock-passkeys';

import { CombinedPasskey } from './combined-passkey';
import { createCombinedCredential, getCombinedCredential } from './combined-webauthn';

const origin = 'vault.example.test';
const signal = new AbortController().signal;
const input = new TextDecoder();
const raw = Uint8Array.of(1).buffer;

function authenticator(first?: Uint8Array, second?: Uint8Array) {
  const key = {
    id: 'AQ',
    rawId: raw,
    type: 'public-key',
    getClientExtensionResults: () => ({ prf: { results: { first, second } } }),
    toJSON: vi.fn(() => {
      throw new Error('Extensions must not be serialized');
    }),
    response: {
      clientDataJSON: raw,
      attestationObject: raw,
      authenticatorData: raw,
      signature: raw,
      userHandle: null,
    },
  };
  const create = vi.fn<CredentialsContainer['create']>().mockResolvedValue(key);
  const get = vi.fn<CredentialsContainer['get']>().mockResolvedValue(key);
  const view = {
    isSecureContext: true,
    crypto,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    location: { hostname: origin },
    navigator: { credentials: { create, get } },
  } as unknown as Window;

  Object.defineProperty(view, 'top', { value: view });

  return { view, get, create, key };
}

describe('combined credential PRF', () => {
  it('imports the creation result and serializes only attestation fields', async () => {
    const first = new Uint8Array(32).fill(7);
    const { view, create, key } = authenticator(first);
    const result = await createCombinedCredential(
      view,
      {
        rp: { name: 'Example', id: origin },
        user: { name: 'synthetic@example.test', id: 'AQ', displayName: 'Synthetic' },
        challenge: 'BA',
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      },
      signal,
      ['personal'],
    );

    expect(create).toHaveBeenCalledOnce();
    expect(input.decode(create.mock.calls[0][0]?.publicKey?.extensions?.prf?.eval?.first)).toBe(
      'nive.vault.prf.personal.v1',
    );

    expect(result.response).toEqual({
      id: 'AQ',
      rawId: 'AQ',
      type: 'public-key',
      response: { clientDataJSON: 'AQ', attestationObject: 'AQ', transports: undefined },
    });

    expect(result.evaluation.keys.personal).toMatchObject({ algorithm: { name: 'HKDF' }, extractable: false });

    result.evaluation.discard();
    expect(first).toEqual(new Uint8Array(32));
    expect(key.toJSON).not.toHaveBeenCalled();
  });

  it('verifies one vault assertion for both uses without posting extension results', async () => {
    const personal = new Uint8Array(32).fill(7);
    const household = new Uint8Array(32).fill(8);
    const { view, create, get, key } = authenticator(personal, household);
    const fetch = vi
      .fn<Window['fetch']>()
      .mockResolvedValueOnce(Response.json({ csrfToken: 'synthetic' }))
      .mockResolvedValueOnce(Response.json({ challengeId: 'synthetic', options: { rpId: origin, challenge: 'BA' } }))
      .mockResolvedValueOnce(Response.json({ csrfToken: 'synthetic' }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const gesture = vi.fn();

    view.fetch = fetch;

    const evaluated = await evaluateVaultPasskey(view, 'AQ', ['personal', 'household'], signal, gesture);

    try {
      expect(get).toHaveBeenCalledOnce();
      expect(create).not.toHaveBeenCalled();
      expect(gesture).toHaveBeenCalledExactlyOnceWith(signal);
      expect(key.toJSON).not.toHaveBeenCalled();
      const request = get.mock.calls[0][0]?.publicKey;

      expect(input.decode(request?.extensions?.prf?.eval?.first)).toBe('nive.vault.prf.personal.v1');
      expect(input.decode(request?.extensions?.prf?.eval?.second)).toBe('nive.vault.prf.household.v1');
      expect(request?.allowCredentials).toEqual([{ type: 'public-key', id: raw }]);
      expect(fetch.mock.calls.at(-1)?.[1]?.body).toBe(
        JSON.stringify({
          challengeId: 'synthetic',
          response: {
            id: 'AQ',
            rawId: 'AQ',
            type: 'public-key',
            response: { clientDataJSON: 'AQ', authenticatorData: 'AQ', signature: 'AQ' },
          },
        }),
      );

      expect(Object.keys(evaluated.keys).sort()).toEqual(['household', 'personal']);
      expect(personal).toEqual(new Uint8Array(32));
      expect(household).toEqual(new Uint8Array(32));
    } finally {
      evaluated.discard();
    }
  });

  it('reads a Household-only result from first and wipes any unrequested result', async () => {
    const first = new Uint8Array(32).fill(7);
    const second = new Uint8Array(32).fill(8);
    const { view, get } = authenticator(first, second);
    const { evaluation } = await getCombinedCredential(view, { rpId: origin, challenge: 'BA' }, signal, ['household']);
    const evaluationRequest = get.mock.calls[0][0]?.publicKey?.extensions?.prf?.eval;

    expect(input.decode(evaluationRequest?.first)).toBe('nive.vault.prf.household.v1');
    expect(evaluationRequest?.second).toBeUndefined();
    expect(Object.keys(evaluation.keys)).toEqual(['household']);

    evaluation.discard();
    expect(first).toEqual(new Uint8Array(32));
    expect(second).toEqual(new Uint8Array(32));
  });

  it.each([
    { firstLength: 32, secondLength: 32, secondByte: 7, expected: [] },
    { firstLength: 31, secondLength: 32, secondByte: 8, expected: ['household'] },
    { firstLength: 32, secondLength: 31, secondByte: 8, expected: ['personal'] },
    { firstLength: 32, secondLength: 0, secondByte: 8, expected: ['personal'] },
    { firstLength: 0, secondLength: 0, secondByte: 8, expected: [] },
  ])('keeps only usable distinct results ($firstLength, $secondLength, $secondByte)', async (test) => {
    const first = new Uint8Array(test.firstLength).fill(7);
    const second = new Uint8Array(test.secondLength).fill(test.secondByte);
    const { view, get } = authenticator(test.firstLength ? first : undefined, test.secondLength ? second : undefined);
    const { evaluation } = await getCombinedCredential(view, { rpId: origin, challenge: 'BA' }, signal, [
      'personal',
      'household',
    ]);

    expect(get).toHaveBeenCalledOnce();
    const values = get.mock.calls[0][0]?.publicKey?.extensions?.prf?.eval;

    expect([input.decode(values?.first), input.decode(values?.second)]).toEqual([
      'nive.vault.prf.personal.v1',
      'nive.vault.prf.household.v1',
    ]);

    expect(Object.keys(evaluation.keys)).toEqual(test.expected);

    evaluation.discard();
    expect(first).toEqual(new Uint8Array(test.firstLength));
    expect(second).toEqual(new Uint8Array(test.secondLength));
  });

  it('sends no extension request or response for an account-only assertion', async () => {
    const first = new Uint8Array(32).fill(7);
    const { view, get, key } = authenticator(first);
    const result = await getCombinedCredential(view, { rpId: origin, challenge: 'BA' }, signal);

    expect(get.mock.calls[0][0]?.publicKey?.extensions).toBeUndefined();
    expect(result.response).toEqual({
      id: 'AQ',
      rawId: 'AQ',
      type: 'public-key',
      response: { clientDataJSON: 'AQ', authenticatorData: 'AQ', signature: 'AQ' },
    });

    expect(result.evaluation.keys).toEqual({});

    result.evaluation.discard();
    expect(first).toEqual(new Uint8Array(32));
    expect(key.toJSON).not.toHaveBeenCalled();
  });

  it('limits an anonymous resume locally without including the credential in the options request', async () => {
    const { view, get } = authenticator();
    const request = vi.fn().mockResolvedValueOnce({
      challengeId: 'synthetic-challenge',
      options: { rpId: origin, challenge: 'BA' },
    });

    TestBed.configureTestingModule({
      providers: [
        CombinedPasskey,
        { provide: Session, useValue: { snapshot: () => ({ authenticated: false }) } },
        { provide: AuthHttp, useValue: { request } },
      ],
    });

    const passkey = TestBed.inject(CombinedPasskey);
    const { id, evaluation } = await passkey.authenticate(view, signal, { only: 'AQ', accountOnly: true });

    expect(request).toHaveBeenNthCalledWith(1, 'POST', '/passkeys/combined/authentication/options', {}, signal);
    expect(get.mock.calls[0][0]?.publicKey?.allowCredentials).toEqual([{ id: raw, type: 'public-key' }]);
    expect(id).toBe('AQ');
    evaluation.discard();
  });

  it('erases results when the authenticator returns an unexpected credential', async () => {
    const first = new Uint8Array(32).fill(7);
    const { view } = authenticator(first);

    await expect(
      getCombinedCredential(view, { rpId: origin, challenge: 'BA' }, signal, ['personal'], { only: 'Ag' }),
    ).rejects.toMatchObject({ name: 'NotAllowedError' });

    expect(first).toEqual(new Uint8Array(32));
  });
});
