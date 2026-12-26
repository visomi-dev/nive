/* eslint-disable max-lines -- Pairing initialization and recovery share the same fixture. */
import { Location } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import {
  VaultError,
  type DeviceProof,
  type SigningPin,
  type VaultPasskeyUse,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { WebCryptoDevices, encodeBytes } from '@visomi-stack/web-frontend-db';
import { afterEach, expect, it, vi } from 'vitest';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Session } from '@nive/web-angular/auth/session/session';

import { ClientDatabase } from '../shared/db/database';
import { DatabaseHttp } from '../shared/db/http';
import { UnlockCapabilities } from '../shared/vault/unlock-capabilities';
import { VaultSession } from '../shared/vault/vault-session';

import { ExamplePairingEnrollment } from './example-pairing-enrollment';
import { vaultLocalKey, vaultReviewParams } from './vault-contracts';
import { ExamplePairingDraft } from './example-pairing-draft';
import { ExamplePairingExchange, PairingCodeReadUnavailable } from './example-pairing-exchange';
import { ExampleVaultPairing } from './example-vault-pairing';
import { RecoveryWordsRejected } from './example-vault-recovery';
import { VaultWorkspaces } from './vault-workspaces';

const id = (last: number) => `00000000-0000-4000-8000-00000000000${last}`;
const bytes = (length: number) => encodeBytes(new Uint8Array(length));
const target = { tenantId: id(1), scopeId: id(2), objectId: id(3) };
const signer: SigningPin = { deviceId: id(4), signing: bytes(91), membership: { epoch: 1, checkpoint: bytes(32) } };
const proof = {
  format: 'visomi.device-enrollment',
  version: 1,
  ownerId: id(5),
  deviceId: id(6),
  requestId: id(7),
  challenge: bytes(32),
  expiresAt: '2030-01-01T00:00:00.000Z',
  key: {
    product: 'test',
    domain: 'private-resources',
    scope: { kind: 'resource', tenantId: target.tenantId, groupId: id(8), resourceId: target.scopeId },
    generation: 1,
  },
  keys: { signing: bytes(91), encryption: bytes(422) },
  proof: bytes(64),
} as const satisfies DeviceProof;

afterEach(() => vi.restoreAllMocks());

it('matches the inbox review URL when the requesting device opened a different note', () => {
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: DatabaseHttp, useValue: {} }] });
  const router = TestBed.inject(Router);
  const location = TestBed.inject(Location);
  const drafts = new ExamplePairingDraft(target, window, router, location, {
    api: TestBed.inject(DatabaseHttp),
    use: 'personal',
  });
  const inboxEntry = { ...target, objectId: id(9), requestId: proof.requestId };
  const inbox = router.createUrlTree(['/vault/pairing'], { queryParams: vaultReviewParams(inboxEntry) });
  const recipient = new URL(drafts.reviewLink(proof));

  expect(recipient.pathname + recipient.search).toBe(location.prepareExternalUrl(router.serializeUrl(inbox)));
  expect(recipient.searchParams.get('objectId')).toBe(target.scopeId);
  expect(recipient.searchParams.get('requestId')).toBe(proof.requestId);
});

it('does not open or resume a pairing draft bound to another passkey use', async () => {
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: DatabaseHttp, useValue: {} }] });
  const api = TestBed.inject(DatabaseHttp);
  const router = TestBed.inject(Router);
  const location = TestBed.inject(Location);
  const invited = new ExamplePairingDraft(target, window, router, location, { api, use: 'household' });
  const context: WrappingContext = {
    key: proof.key,
    ownerId: proof.ownerId,
    deviceId: proof.deviceId,
    origin: window.location.origin,
    method: 'passkey-prf',
    methodId: 'AQ',
    use: 'personal',
  };
  const signal = new AbortController().signal;
  const storageKey = invited.draftKey(context.ownerId);
  const entry = JSON.stringify({ context, proof });

  try {
    window.localStorage.setItem(storageKey, entry);

    expect(invited.readDraft(context.ownerId, context.key)).toBeUndefined();

    await expect(invited.resume(context.ownerId, context.key, signal)).resolves.toBeNull();

    expect(window.localStorage.getItem(storageKey)).toBe(entry);

    const correct = { ...context, use: 'household' as const };

    invited.save(correct, { proof });

    await expect(invited.resume(context.ownerId, context.key, signal)).resolves.toMatchObject({ context: correct });
  } finally {
    window.localStorage.removeItem(storageKey);
  }
});

function pairingFixture(
  recipient: boolean,
  credentials?: string[],
  { use = Promise.resolve('personal'), household }: { use?: Promise<VaultPasskeyUse>; household?: true } = {},
) {
  const cancellation = new AbortController();
  const api = { vault: vi.fn().mockResolvedValue(proof) };
  const recoveryTargets = vi.fn().mockResolvedValue([]);

  const readRoster = vi.spyOn(ExamplePairingEnrollment, 'readRoster').mockResolvedValue({
    key: { ...vaultLocalKey(target), generation: 1 },
    epoch: 1,
    phase: 'ready',
    objectBackup: true,
    household,
    membership: { ownerId: proof.ownerId, records: [] },
    devices: [],
  });
  const roster = vi.spyOn(ExamplePairingEnrollment.prototype, 'roster');

  const context = {
    key: proof.key,
    ownerId: proof.ownerId,
    deviceId: signer.deviceId,
    origin: 'http://localhost',
    method: 'pin-argon2id',
    methodId: 'synthetic-method',
  } as const;

  vi.spyOn(ExamplePairingEnrollment.prototype, 'registeredBinding').mockResolvedValue(recipient ? undefined : context);

  if (credentials) {
    vi.spyOn(ExamplePairingDraft.prototype, 'resume').mockResolvedValue(null);
  } else if (recipient) {
    vi.spyOn(ExamplePairingDraft.prototype, 'resume').mockResolvedValue({
      context: { ...context, deviceId: proof.deviceId },
      proof,
      fingerprint: 'synthetic-fingerprint',
      token: '',
      reviewLink: 'https://example.test/security',
      authenticatedSigner: undefined,
    });
  }

  vi.spyOn(WebCryptoDevices.prototype, 'verify').mockResolvedValue(true);

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      ExampleVaultPairing,
      { provide: VaultWorkspaces, useValue: { passkeyUse: vi.fn().mockReturnValue(use), recoveryTargets } },
      { provide: AuthHttp, useValue: { request: vi.fn().mockResolvedValue({ credentialIds: credentials ?? [] }) } },
      { provide: DatabaseHttp, useValue: api },
      { provide: ClientDatabase, useValue: { replica: vi.fn().mockResolvedValue({ close: vi.fn() }) } },
      { provide: UnlockCapabilities, useValue: {} },
      {
        provide: Session,
        useValue: { user: () => ({ id: proof.ownerId }), full: () => true, cancellation: () => cancellation.signal },
      },
      {
        provide: VaultSession,
        useValue: {
          cancellation: () => cancellation.signal,
          canResume: () => true,
          openedWithPrimary: () => true,
          requirePrimary: vi.fn(),
          localLatestBinding: async () => (recipient ? undefined : context),
          lockContext: vi.fn(),
        },
      },
    ],
  });

  return {
    pairing: TestBed.inject(ExampleVaultPairing),
    api,
    readRoster,
    roster,
    cancellation,
    context,
    recoveryTargets,
  };
}

async function setup(recipient = false, credentials?: string[]) {
  const fixture = pairingFixture(recipient, credentials);

  await fixture.pairing.initialize(target, 'localhost', true);

  return fixture;
}

it('opens the local approver view without downloading a roster before approval', async () => {
  const { pairing, readRoster } = await setup();

  expect(pairing.approverReady()).toBe(true);
  expect(readRoster).not.toHaveBeenCalled();
});

it('fetches the recipient roster during directory discovery and stops when the flags disagree', async () => {
  let resolveUse!: (use: VaultPasskeyUse) => void;
  const use = new Promise<VaultPasskeyUse>((resolve) => {
    resolveUse = resolve;
  });
  const { pairing, readRoster } = pairingFixture(true, undefined, { use, household: true });
  const initialized = pairing.initialize(target, 'localhost', true);

  try {
    await vi.waitFor(() => expect(readRoster).toHaveBeenCalledOnce());

    expect(pairing.ready()).toBe(false);
  } finally {
    resolveUse('personal');

    await initialized;
  }

  expect(pairing.ready()).toBe(false);
  expect(pairing.vaultUse()).toBeUndefined();
  expect(pairing.pending()).toBeNull();
  expect(pairing.message()).toBeTruthy();
});

it.each([
  { credentials: [], mayCreate: true, kind: 'no' },
  { credentials: ['AQ'], mayCreate: false, kind: 'an existing' },
])('allows creation with $kind vault credential in the account directory', async ({ credentials, mayCreate }) => {
  const { pairing } = await setup(true, credentials);

  expect(pairing.mayCreatePasskey()).toBe(mayCreate);
});

it.each(['idle', 'pagehide'] as const)('clears recovery drafts on %s with no open custody', async (reason) => {
  const { pairing } = await setup();

  vi.useFakeTimers();

  try {
    pairing.selectRecovery('file');
    pairing.setRecoveryInput(new File([], 'synthetic-recovery.txt'));
    pairing.setRecoveryWords('synthetic words');
    pairing.setRequestPin('123456');
    pairing.setRequestPin('123456', true);

    vi.advanceTimersByTime(299_999);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(pairing.recoveryPassphrase().length).toBeGreaterThan(0);

    if (reason === 'idle') {
      vi.advanceTimersByTime(1);
    } else {
      window.dispatchEvent(new Event('pagehide'));
      window.dispatchEvent(new Event('pageshow'));
    }

    expect(pairing.recoveryPassphrase()).toBe('');
    expect(pairing.recoveryInput()).toBeNull();
    expect(pairing.pin()).toBe('');
    expect(pairing.confirmPin()).toBe('');
  } finally {
    pairing.clearRecoveryInputs();
    vi.useRealTimers();
  }
});

it.each([
  { source: 'file', input: new File(['synthetic invalid recovery'], 'recovery.txt', { type: 'text/plain' }) },
  { source: 'pasted text', input: 'synthetic invalid recovery' },
])('rejects malformed recovery $source before consulting the roster or provisioning custody', async ({ input }) => {
  const { pairing, api, roster } = await setup(true);

  roster.mockClear();
  api.vault.mockClear();
  pairing.restartRequest();
  pairing.setRecoveryInput(input);
  pairing.recoveryPassphrase.set('synthetic words for a unit test');
  pairing.pin.set('104608');
  pairing.confirmPin.set('104608');

  await pairing.request(true);

  expect(pairing.message()).toContain('We couldn’t open the file. Check the file and its six words, then try again.');
  expect(pairing.recoveryInput()).toBeNull();
  expect(pairing.recoveryPassphrase().length).toBe(0);
  expect(roster).not.toHaveBeenCalled();
  expect(api.vault).toHaveBeenCalledExactlyOnceWith(
    '/recovery-authentication',
    undefined,
    expect.any(AbortSignal),
    'GET',
    {
      waitIfLimited: true,
    },
  );
});

it.each([
  ['Format: visomi.vault-recovery.v2', 'This TXT file is version 2. Find a newer backup'],
  [
    '{"format":"visomi.vault-recovery.v1"}',
    'This older JSON file can’t open this vault. Find your Nive recovery TXT file',
  ],
  ['# Visomi Vault recovery key', 'This Visomi Vault file is too old. Link from a device'],
])('explains what to do with unsupported format %s', async (input, message) => {
  const { pairing, roster } = await setup(true);

  roster.mockClear();
  pairing.restartRequest();
  pairing.setRecoveryInput(input);

  await pairing.request();

  expect(pairing.message()).toContain(message);
  expect(pairing.recoveryInput()).toBeNull();
  expect(roster).not.toHaveBeenCalled();
});

it.each(['cancel', 'lock', 'exit'])('clears recovery inputs on %s', async (action) => {
  const { pairing, cancellation } = await setup(true);

  pairing.setRecoveryInput('synthetic contents');
  pairing.recoveryPassphrase.set('synthetic words for a unit test');

  switch (action) {
    case 'cancel':
      pairing.cancelOperation();
      break;
    case 'lock':
      cancellation.abort();
      break;
    default:
      TestBed.resetTestingModule();
  }

  expect(pairing.recoveryInput()).toBeNull();
  expect(pairing.recoveryPassphrase().length).toBe(0);
});

it.each([true, false])('warns after successful recovery only for a legacy file (%s)', async (legacy) => {
  const { pairing, api, context } = await setup(true);
  const recover = vi.spyOn(ExamplePairingEnrollment.prototype, 'recover').mockResolvedValue(true);
  const draft = {
    context,
    proof,
    custody: {},
    authority: { legacy, recipient: { deviceId: proof.deviceId } },
  } as Awaited<ReturnType<ExamplePairingDraft['openRequest']>>;

  const open = vi.spyOn(ExamplePairingDraft.prototype, 'openRequest').mockResolvedValue(draft);

  vi.spyOn(ExamplePairingDraft.prototype, 'save').mockImplementation(() => undefined);
  pairing.restartRequest();
  pairing.setRecoveryInput('synthetic contents');
  pairing.setRecoveryWords('synthetic file phrase');
  let authenticated!: () => void;
  const authentication = new Promise<void>((resolve) => {
    authenticated = resolve;
  });

  api.vault.mockReturnValueOnce(authentication);
  const submitted = pairing.request();

  window.dispatchEvent(new Event('pagehide'));
  authenticated();

  await submitted;

  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({ recovery: 'synthetic contents', passphrase: 'synthetic file phrase' }),
  );

  expect(recover).toHaveBeenCalledOnce();
  expect(pairing.paired()).toBe(true);
  expect(pairing.message()).toContain(
    legacy ? 'This older file opens your vault without the six words.' : 'replace this file backup with 12 words.',
  );

  expect(pairing.recoveryInput()).toBeNull();
});

it('deletes the server request after reload discards the recipient code', async () => {
  const { pairing, api } = await setup(true);

  expect(pairing.recipientEnd()).toBe('unconfirmed');
  expect(api.vault).toHaveBeenCalledExactlyOnceWith(
    `/tenants/${target.tenantId}/scopes/${target.scopeId}/domains/private-resources/devices/pairing/${proof.requestId}`,
    undefined,
    undefined,
    'DELETE',
  );
});

it('closes an expired or retired review and will load a fresh request', async () => {
  const { pairing, api } = await setup();
  const view = new AbortController().signal;

  api.vault.mockRejectedValueOnce(new HttpErrorResponse({ status: 404, error: { error: 'device_challenge_invalid' } }));

  await pairing.loadReview(proof.requestId, view);

  expect(pairing.reviewFailure()).toBe('ended');
  expect(pairing.reviewProof()).toBeNull();
  api.vault.mockResolvedValueOnce({ ...proof, expiresAt: '2000-01-01T00:00:00.000Z' });

  await pairing.loadReview(proof.requestId, view);

  expect(pairing.reviewFailure()).toBe('ended');
  expect(pairing.reviewProof()).toBeNull();

  await pairing.loadReview(proof.requestId, view);

  expect(pairing.reviewFailure()).toBeNull();
  expect(pairing.reviewProof()).toEqual(proof);
});

it('closes an open vault review at the known deadline', async () => {
  const { pairing, api } = await setup();

  vi.useFakeTimers();

  try {
    api.vault.mockResolvedValueOnce({ ...proof, expiresAt: new Date(Date.now() + 5_000).toISOString() });

    await pairing.loadReview(proof.requestId, new AbortController().signal);

    TestBed.tick();

    expect(pairing.reviewProof()).not.toBeNull();

    await vi.advanceTimersByTimeAsync(5_000);

    expect(pairing.reviewProof()).toBeNull();
    expect(pairing.reviewFailure()).toBe('expired');
  } finally {
    vi.useRealTimers();
  }
});

it('clears the approver form after the exchange ends and blocks another submission', async () => {
  const { pairing } = await setup();

  vi.spyOn(ExamplePairingEnrollment.prototype, 'approve').mockImplementation(
    async (_proof, _owner, _signal, { verification: verify }) => {
      if (typeof verify === 'function') {
        await verify(signer);
      }

      return 'approved';
    },
  );

  let endExchange!: (error: unknown) => void;
  const outcome = new Promise<void>((_, reject) => {
    endExchange = reject;
  });
  const verify = vi.spyOn(ExamplePairingExchange.prototype, 'authenticateRecipient').mockReturnValue(outcome);

  await pairing.loadReview(proof.requestId, new AbortController().signal);

  const approval = pairing.approveReview('1234 5678');

  expect(pairing.busy()).toBe(true);
  expect(pairing.reviewFailure()).toBeNull();
  endExchange(new VaultError('unavailable'));

  await approval;

  expect(pairing.reviewFailure()).toBe('ended');
  expect(pairing.reviewProof()).toBeNull();
  expect(pairing.busy()).toBe(false);

  await pairing.approveReview('12345678');

  expect(verify).toHaveBeenCalledOnce();
});

it('keeps the current review available after a transient exchange read failure', async () => {
  const { pairing } = await setup();

  vi.spyOn(ExamplePairingEnrollment.prototype, 'approve').mockImplementation(
    async (_proof, _owner, _signal, { verification: verify }) => {
      if (typeof verify === 'function') {
        await verify(signer);
      }

      return 'approved';
    },
  );
  const verify = vi
    .spyOn(ExamplePairingExchange.prototype, 'authenticateRecipient')
    .mockRejectedValueOnce(new PairingCodeReadUnavailable())
    .mockResolvedValueOnce(undefined);

  await pairing.loadReview(proof.requestId, new AbortController().signal);

  await pairing.approveReview('12345678');

  expect(pairing.reviewProof()).toEqual(proof);
  expect(pairing.reviewFailure()).toBeNull();
  expect(pairing.message()).toContain('Enter the code again');

  await pairing.approveReview('12345678');

  expect(verify).toHaveBeenCalledTimes(2);
  expect(pairing.reviewProof()).toBeNull();
});

it.each([
  ['abacus', 'Enter all 12 recovery words.'],
  [`${'abacus '.repeat(4)}invalid! ${'abacus '.repeat(7)}`, 'Word 5 isn’t on the recovery word list.'],
])('preserves invalid recovery input and the PIN before making a request', async (phrase, message) => {
  const { pairing, api } = await setup(true);

  pairing.restartRequest();
  pairing.selectRecovery('words');

  await vi.waitFor(() => expect(pairing.recoveryVerified()).toBe(true));

  expect(api.vault).toHaveBeenCalledWith('/recovery-authentication', undefined, expect.any(AbortSignal), 'GET', {
    waitIfLimited: true,
  });

  api.vault.mockClear();

  pairing.setRecoveryWords(phrase);
  pairing.pin.set('104608');
  pairing.confirmPin.set('104608');

  await pairing.request(true);

  expect(pairing.message()).toBe(message);
  expect(pairing.recoveryPassphrase() === phrase).toBe(true);
  expect(pairing.pin().length).toBe(6);
  expect(pairing.confirmPin().length).toBe(6);
  expect(api.vault).not.toHaveBeenCalled();
});

it.each([503, 401])('only requires reauthentication when account verification asks for it (%s)', async (code) => {
  const { pairing, api } = await setup(true);

  api.vault.mockRejectedValueOnce(
    new HttpErrorResponse({
      status: code,
      error: { error: code === 401 ? 'reauthentication_required' : 'unavailable' },
    }),
  );

  pairing.selectRecovery('words');

  await vi.waitFor(() => expect(pairing.busy()).toBe(false));

  expect(pairing.recoveryVerified()).toBe(false);
  expect(pairing.recoveryReauth()).toBe(code === 401);

  if (!(code === 503)) {
    return;
  }

  expect(Boolean(pairing.message())).toBe(true);

  await pairing.verifyRecovery();

  expect(pairing.recoveryVerified()).toBe(true);
});

it('asks the person to wait ten minutes when recovery downloads are limited', async () => {
  const { pairing, api, roster } = await setup(true);

  pairing.restartRequest();
  pairing.selectRecovery('words');

  await vi.waitFor(() => expect(pairing.recoveryVerified()).toBe(true));

  roster.mockResolvedValueOnce({
    key: proof.key,
    epoch: 1,
    phase: 'ready',
    membership: { ownerId: proof.ownerId, records: [] },
    devices: [
      { id: signer.deviceId, ownerId: proof.ownerId, ...proof.keys, revokedAt: null, recoveryCopyAvailable: true },
    ],
  });

  api.vault.mockRejectedValueOnce(new HttpErrorResponse({ status: 429 }));

  pairing.setRecoveryWords(' abacus  '.repeat(12).toUpperCase());
  pairing.pin.set('104608');
  pairing.confirmPin.set('104608');

  await pairing.request(true);

  expect(pairing.message()).toBe('Wait ten minutes before trying again.');
  expect(api.vault.mock.calls.at(-1)?.[0].endsWith('/recovery-copies')).toBe(true);
  expect(api.vault.mock.calls.at(-1)?.[1]).toEqual({});
});

it('recovers another scope when the selected vault does not accept the words', async () => {
  const { pairing, roster, recoveryTargets, context } = await setup(true);
  const second = { ...target, scopeId: id(9) };
  const words = 'abacus '.repeat(12).trim();

  recoveryTargets.mockResolvedValue([
    { target, use: 'personal' },
    { target: second, use: 'household' },
  ]);
  const registered = {
    ...context,
    key: { ...context.key, scope: { ...context.key.scope, resourceId: second.scopeId } },
  };
  const otherRoster = {
    key: registered.key,
    epoch: 1,
    phase: 'ready' as const,
    membership: { ownerId: proof.ownerId, records: [] },
    devices: [
      {
        id: signer.deviceId,
        ownerId: proof.ownerId,
        signing: signer.signing,
        encryption: proof.keys.encryption,
        revokedAt: null,
        removalRequested: false,
        recoveryCopyAvailable: true as const,
      },
    ],
  };

  roster.mockResolvedValue(otherRoster);
  const open = vi
    .spyOn(ExamplePairingDraft.prototype, 'openRequest')
    .mockRejectedValueOnce(new RecoveryWordsRejected())
    .mockResolvedValueOnce({
      context: registered,
      proof,
      fingerprint: 'synthetic-fingerprint',
      registry: otherRoster,
      enrolled: false,
      custody: { ready: true },
      authority: { recipient: { deviceId: signer.deviceId } },
    } as unknown as Awaited<ReturnType<ExamplePairingDraft['openRequest']>>);
  const recover = vi.spyOn(ExamplePairingEnrollment.prototype, 'recover').mockResolvedValue(true);

  pairing.restartRequest();
  pairing.selectRecovery('words');

  await vi.waitFor(() => expect(pairing.recoveryVerified()).toBe(true));

  pairing.setRecoveryWords(words);
  pairing.pin.set('104608');
  pairing.confirmPin.set('104608');

  await pairing.request(true);

  expect(open.mock.calls.map(([request]) => request.words === words)).toEqual([true, true]);
  expect(recover).toHaveBeenCalledTimes(1);
  expect(pairing.recoveryResults().map(({ status }) => status)).toEqual(['wrong-words', 'recovered']);
  expect(pairing.recoveryPassphrase()).toBe('');
});
