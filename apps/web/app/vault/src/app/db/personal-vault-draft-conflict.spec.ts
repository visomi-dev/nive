import { DOCUMENT } from '@angular/common';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute } from '@angular/router';
import { addAccount, emptyLedger, personalLedgerObjectId, splitPersonalLedger } from '@nive/finance';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Session } from '@nive/web-angular/auth/session/session';
import {
  deviceProofMessage,
  membershipMessage,
  nextMembership,
  syncCheckpointMessage,
  syncReadSchema,
  type DataEnvelope,
  type DeviceChallenge,
  type MembershipPayload,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import {
  encodeBytes,
  membershipCrypto,
  replicaId,
  WebCryptoCipher,
  webCryptoDigest,
  type DeviceCustody,
} from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage } from '@visomi-stack/web-frontend-db/storage';

import { ClientDatabase } from '../shared/db/database';
import { DatabaseHttp } from '../shared/db/http';
import { VaultSession } from '../shared/vault/vault-session';

import type { VaultRoster } from './example-membership';
import { PersonalVaultDraft } from './personal-vault-draft';
import { vaultLocalKey } from './vault-contracts';
import { VaultResource, vaultWorkspaceUse } from './vault-resource';

afterEach(() => TestBed.resetTestingModule());

async function enrolledDevice({ key, ownerId, deviceId }: WrappingContext) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicKey = await crypto.subtle.exportKey('spki', pair.publicKey);
  const sign = async (message: string) => {
    const bytes = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      pair.privateKey,
      new TextEncoder().encode(message),
    );

    return encodeBytes(new Uint8Array(bytes));
  };
  const keys = { signing: encodeBytes(new Uint8Array(publicKey)), encryption: encodeBytes(new Uint8Array(422)) };
  const challenge: DeviceChallenge = {
    format: 'visomi.device-enrollment',
    version: 1,
    key,
    ownerId,
    deviceId,
    requestId: crypto.randomUUID(),
    challenge: encodeBytes(new Uint8Array(32)),
    expiresAt: '2026-11-28T12:00:00.000Z',
    keys,
  };
  const deviceProof = await sign(deviceProofMessage(challenge));
  const proof = { ...challenge, proof: deviceProof };
  const payload: MembershipPayload = {
    key,
    ownerId,
    signer: deviceId,
    epoch: 1,
    previous: null,
    change: { kind: 'bootstrap', memberKind: 'device', proof },
  };
  const { pin } = await nextMembership(membershipCrypto(crypto), payload);
  const signature = await sign(membershipMessage(payload));
  const registry: VaultRoster = {
    key,
    epoch: 1,
    phase: 'ready',
    devices: [{ id: deviceId, ownerId, ...keys, revokedAt: null }],
    membership: { ownerId, records: [{ version: 2, payload, next: pin.checkpoint, signature }] },
  };

  return { registry, pin, keys };
}

it('keeps the Personal offline draft after a competing write until the user chooses the synced version', async () => {
  const target = {
    product: 'nive' as const,
    tenantId: crypto.randomUUID(),
    scopeId: crypto.randomUUID(),
    objectId: personalLedgerObjectId,
  };
  const binding: WrappingContext = {
    key: { ...vaultLocalKey(target), generation: 1 },
    ownerId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    origin: 'https://synthetic.example.test',
    method: 'passkey-prf',
    methodId: 'AQ',
    use: 'personal',
  };
  const device = await enrolledDevice(binding);
  const signalForSession = new AbortController().signal;
  const cipher = new WebCryptoCipher(crypto);
  const vaultKey = await cipher.importDataKey(new Uint8Array(32).fill(1));
  const draftKey = await cipher.importDataKey(new Uint8Array(32).fill(2));
  const context = {
    key: binding.key,
    target: binding.key.scope,
    objectId: target.objectId,
    schemaVersion: 1,
    revision: 1,
    kind: 'record' as const,
    previousCheckpoint: null,
  };
  const account = (name: string) =>
    addAccount(emptyLedger(), crypto.randomUUID(), { name, currency: 'MXN', openingMinor: '0' });
  const local = account('Device A draft');
  const remote = account('Device B account');
  const { index } = splitPersonalLedger(remote, () => crypto.randomUUID());
  const envelope = await cipher.seal(vaultKey, context, new TextEncoder().encode(JSON.stringify(index)));
  const checkpoint = await webCryptoDigest(crypto)(syncCheckpointMessage(1, null, envelope));
  const event = { cursor: 1, checkpoint, previousCheckpoint: null, envelope };
  const initial = { cursor: 0, checkpoint: null, generation: 1, epoch: 1 };
  let pin: Awaited<ReturnType<IndexedDbReplicaStorage['pin']>> = initial;
  let committed: DataEnvelope | undefined;
  const drafts = new Map<string, Awaited<ReturnType<IndexedDbReplicaStorage['localDraft']>>>();
  const draft = () => [...drafts.entries()].find(([key]) => !key.includes('kept-change-v1'))?.[1];
  const storage = {
    pin: async () => pin,
    unit: async () => committed,
    revision: async () => committed?.context.revision ?? 0,
    pending: async () => undefined,
    pendingEntry: async () => undefined,
    membershipPin: async () => device.pin,
    advanceMembership: vi.fn(async () => undefined),
    advanceControl: vi.fn(async () => undefined),
    removeLocalDrafts: vi.fn(async () => undefined),
    localDraft: async (key: string) => drafts.get(key),
    saveLocalDraft: vi.fn<IndexedDbReplicaStorage['saveLocalDraft']>(async (key, _expected, next, authorize) => {
      authorize();

      if (next) {
        drafts.set(key, next);
      } else {
        drafts.delete(key);
      }
    }),
    enqueue: vi.fn<IndexedDbReplicaStorage['enqueue']>(),
    commit: vi.fn<IndexedDbReplicaStorage['commit']>(async (_id, _before, next, events) => {
      committed = events.at(-1)?.envelope ?? committed;
      pin = next;
    }),
    close: vi.fn(),
  };
  const custody = {
    ready: true,
    publicKeys: async () => device.keys,
    sign: vi.fn<DeviceCustody['sign']>(async (action) => ({ ...action, signature: encodeBytes(new Uint8Array(64)) })),
    encryptLocalDraft: (_id: string, bytes: Uint8Array) => cipher.seal(draftKey, context, bytes),
    decryptLocalDraft: (_id: string, saved: DataEnvelope) => cipher.open(draftKey, context, saved),
    lock: vi.fn(),
  };
  const api = {
    vault: vi.fn(async (path: string, body: unknown) => {
      if (path.endsWith('/devices')) {
        return device.registry;
      }

      expect(path).toMatch(/\/sync\/pull$/);
      const request = syncReadSchema.parse(body);

      return {
        protocol: 2,
        epoch: 1,
        generation: 1,
        phase: 'ready',
        writerAccepted: 1,
        more: false,
        head: { cursor: 1, checkpoint },
        events: request.head.cursor === 0 ? [event] : [],
      };
    }),
  };
  const ready = signal(true);
  const vault = {
    ready,
    isOpen: ready,
    canResume: () => true,
    resume: () => true,
    localLatestBinding: async () => binding,
    device: async () => custody,
    isSelected: () => true,
    openedWithPrimary: () => true,
    withSelected: async () => undefined,
    cancellation: () => signalForSession,
    writer: () => ({ begin: vi.fn(), reconcile: vi.fn(async () => undefined) }),
    pinReplacementStorage: () => ({ pinReplacement: async () => undefined }),
    readEnvelope: async (saved: DataEnvelope) => {
      await cipher.open(vaultKey, context, saved);
    },
    readTextEnvelope: async (saved: DataEnvelope) => {
      const bytes = await cipher.open(vaultKey, context, saved);

      return new TextDecoder().decode(bytes);
    },
    release: vi.fn(),
  };

  TestBed.configureTestingModule({
    providers: [
      VaultResource,
      { provide: vaultWorkspaceUse, useValue: 'personal' },
      { provide: DOCUMENT, useValue: { defaultView: { crypto } } },
      { provide: ActivatedRoute, useValue: { snapshot: { data: { offlinePersonal: true } } } },
      {
        provide: Session,
        useValue: {
          user: signal({ id: binding.ownerId }),
          full: signal(true),
          operationVersion: signal(0),
          cancellation: () => signalForSession,
          token: async () => 'synthetic-csrf',
        },
      },
      { provide: VaultSession, useValue: vault },
      { provide: DatabaseHttp, useValue: api },
      { provide: ClientDatabase, useValue: { replica: async () => storage } },
      { provide: AuthHttp, useValue: {} },
    ],
  });

  const resource = TestBed.inject(VaultResource);

  await resource.resume(target, binding, 'synthetic.example.test', true);

  await resource.savePersonalLedger(target, local, 0, vi.fn(), { online: false });

  const saved = draft();
  const shown = resource.object();
  const replica = replicaId(binding.ownerId, binding.key, binding.key.scope);
  const review = new PersonalVaultDraft(storage, custody, replica, binding, {
    crypto,
    current: () => undefined,
    reviewObjectId: target.objectId,
  });
  const savedCopy = await review.read();

  expect(saved).toBeDefined();
  expect(shown).toMatchObject({ draft: expect.any(String), text: JSON.stringify(local) });
  expect(JSON.parse(savedCopy?.text ?? 'null')).toEqual({ id: shown?.draft, base: emptyLedger(), proposal: local });
  expect(JSON.stringify(savedCopy?.envelope).includes('Device A draft')).toBe(false);
  expect(api.vault).not.toHaveBeenCalled();

  await expect(resource.synchronize(target)).rejects.toMatchObject({ code: 'revision-conflict' });

  expect(committed).toEqual(envelope);
  expect(draft()).toEqual(saved);
  expect(resource.object()).toEqual(shown);
  expect(resource.pending()).toBe(true);
  expect(resource.conflict()).toBe(true);
  expect(resource.batchOutcomeUnknown()).toBe(false);
  expect(resource.keptLedgerCopy()).toMatchObject({ base: emptyLedger(), proposal: local });
  expect(storage.enqueue).not.toHaveBeenCalled();

  await resource.useSynchronized(target);

  const synced = resource.object();
  const discardedCopy = await review.read();

  expect(draft()).toBeUndefined();
  expect(discardedCopy).toBeUndefined();
  expect(synced).toMatchObject({ revision: 1 });
  expect(JSON.parse(synced?.text ?? 'null')).toEqual(remote);
  expect(resource.pending()).toBe(false);
  expect(resource.conflict()).toBe(false);
  expect(resource.keptLedgerCopy()).toBeUndefined();
});
