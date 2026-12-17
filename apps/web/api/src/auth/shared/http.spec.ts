import { request as expressRequest, type Request } from 'express';
import { describe, expect, it, vi } from 'vitest';

import { passwordContracts } from '../password/contract';

import { factorSchema, identifierSchema } from './contracts';
import { destroySession, resolveMailLocale, sessionView } from './http';
import { requireFull, validPrincipal } from './identity';

describe('public authentication parsing and session projection', () => {
  it.each([null, [], {}, { kind: 'other', code: '123456' }, { kind: 'email', code: '123456', unexpected: true }])(
    'rejects invalid factor %j',
    (input) => {
      expect(factorSchema.safeParse(input).success).toBe(false);
    },
  );
  it('projects only public state for a migrated user who still needs an email', () => {
    const request = {
      user: { id: 'synthetic', level: 'unverified' },
      session: { csrf: 'synthetic' },
      isAuthenticated: () => true,
    } as unknown as Request;

    expect(sessionView(request)).toMatchObject({
      user: { email: null, emailVerified: false },
      method: null,
      nextStep: 'add_email',
    });
  });
  it('sanitizes failed destruction and invalid field shapes', async () => {
    const destroy = vi.fn((callback: (error: Error) => void) => callback(new Error('SYNTHETIC_PRIVATE_SQL')));

    await expect(destroySession({ session: { destroy } } as unknown as Request)).rejects.toMatchObject({
      code: 'session_unavailable',
    });

    expect(identifierSchema.safeParse('invalid').success).toBe(false);
    expect(passwordContracts.signIn.request.shape.body.safeParse([]).success).toBe(false);
  });
  it.each([
    { id: 'synthetic', version: 1, authenticatedAt: 1 },
    { id: 'synthetic', version: 1, authenticatedAt: 1, method: 'password' },
    { id: 'synthetic', version: 1, authenticatedAt: 1, method: 'password', level: 'other' },
    { id: 'synthetic', version: -1, authenticatedAt: 1, method: 'password', level: 'full' },
  ])('rejects malformed or legacy principals %j', (user) => {
    expect(validPrincipal(user)).toBe(false);
  });
  it('denies an unverified principal even when Passport considers it authenticated', () => {
    expect(() =>
      requireFull({
        id: 'synthetic',
        authenticatedAt: Date.now(),
        method: 'password',
        version: 1,
        level: 'unverified',
        emailVerified: false,
      }),
    ).toThrow('account_verification_required');
  });
});

describe('authentication mail language', () => {
  it.each([
    ['prefers explicit English', 'en', 'es-MX', 'en'],
    ['prefers explicit Spanish', 'es', 'en-US', 'es'],
    ['honors browser language weights and regional variants', undefined, 'fr-CA, es-MX;q=0.4, en-US;q=0.8', 'en'],
    ['ignores browser languages excluded with zero weight', undefined, 'en-US;q=0, es-MX;q=0.5', 'es'],
    ['accepts only the allowlisted explicit values', 'en-US', 'es-MX', 'es'],
    ['falls back to the browser for an invalid value', 'invalid', 'en-GB', 'en'],
    ['defaults to Spanish for unsupported browser languages', undefined, 'fr-CA', 'es'],
    ['defaults to Spanish when the language is missing', undefined, undefined, 'es'],
  ])('%s', (_scenario, explicit, accepted, expected) => {
    const request: Request = Object.assign(Object.create(expressRequest), {
      headers: { 'x-auth-locale': explicit, 'accept-language': accepted },
    });

    expect(resolveMailLocale(request)).toBe(expected);
  });
});
