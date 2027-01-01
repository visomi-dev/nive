import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Session } from '@nive/web-angular/auth/session/session';
import {
  addAccount,
  diffPersonalLedger,
  editMovement,
  emptyLedger,
  personalLedgerObjectId,
  postMovement,
  voidMovement,
} from '@nive/finance';
import {
  createOperationId,
  dataEnvelopeSchema,
  membershipRecipient,
  syncBatchBody,
  syncCheckpointMessage,
  verifyMembershipRecord,
  type DataContext,
  type DataEnvelope,
  type SyncActivityEvent,
  type SyncActivityPage,
  type SyncHead,
} from '@visomi-stack/shared-db';
import { encodeBytes, membershipCrypto, WebCryptoCipher, WebCryptoDevices } from '@visomi-stack/web-frontend-db';

import { PersonalActivityState } from '../finance/personal/activity/personal-activity-state';

import { activityMovementKey, readPersonalActivity, type ActivityCheckpoint } from './personal-activity';
import { rosterSchema, vaultLocalKey } from './vault-contracts';
import { VaultWorkspace } from './vault-workspace';

const verifier = membershipCrypto(crypto);
const devices = new WebCryptoDevices(crypto);
const zero = { cursor: 0, checkpoint: null };
const time = '2026-12-24T10:00:00.000Z';
const account = crypto.randomUUID();
const movement = crypto.randomUUID();
const baseline = addAccount(emptyLedger(), account, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '1000' });
const posted = postMovement(baseline, movement, {
  kind: 'expense',
  accountId: account,
  amountMinor: '25',
  date: '2026-12-21',
  note: 'Synthetic books',
});

type Write = { objectId: string; expectedRevision?: number; text: string | null };
type FixtureOptions = {
  revoked?: boolean;
  corrupt?: boolean;
  floor?: SyncHead;
  pages?: SyncActivityPage[];
};
let identity: Awaited<ReturnType<WebCryptoDevices['createIdentity']>>;

beforeAll(async () => {
  const created = await devices.createIdentity();

  identity = created;
});

async function fixture({ encrypted = false, pageSize = 3 } = {}) {
  const key = {
    ...vaultLocalKey({ product: 'synthetic-example', tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() }),
    generation: 1,
  };
  const ownerId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const keys = await devices.publicKeys(identity);
  const proof = await devices.prove(identity, {
    format: 'visomi.device-enrollment',
    version: 1,
    key,
    ownerId,
    deviceId,
    keys,
    requestId: crypto.randomUUID(),
    challenge: encodeBytes(new Uint8Array(32)),
    expiresAt: time,
  });
  const bootstrap = await devices.signMembership(identity, {
    ownerId,
    key,
    epoch: 1,
    signer: deviceId,
    previous: null,
    change: { kind: 'bootstrap', memberKind: 'device', proof },
  });
  let head = await verifyMembershipRecord(verifier, bootstrap);
  const records = [bootstrap];
  const events: SyncActivityEvent[] = [];
  const clear = new Map<string, string>();
  const cipher = new WebCryptoCipher(crypto);
  let contentKey: CryptoKey | null = null;
  let position: SyncHead = zero;

  if (encrypted) {
    const keyMaterial = await cipher.importDataKey(crypto.getRandomValues(new Uint8Array(32)));

    contentKey = keyMaterial;
  }

  const append = async ({ objectId, expectedRevision = 0, text }: Write) => {
    const nonce = encodeBytes(crypto.getRandomValues(new Uint8Array(12)));
    const context: DataContext = {
      key,
      target: key.scope,
      objectId,
      schemaVersion: 1,
      revision: expectedRevision + 1,
      kind: text === null ? 'tombstone' : 'record',
      previousCheckpoint: position.checkpoint,
    };
    let envelope: DataEnvelope;

    if (contentKey) {
      const sealed = await cipher.seal(contentKey, context, new TextEncoder().encode(text ?? ''));

      envelope = sealed;
    } else {
      envelope = dataEnvelopeSchema.parse({
        format: 'visomi.data',
        version: 2,
        algorithm: 'A256GCM',
        nonce,
        ciphertext: encodeBytes(new Uint8Array(24)),
        context,
      });

      clear.set(nonce, text ?? '');
    }

    const cursor = position.cursor + 1;
    const checkpoint = await verifier.digest(syncCheckpointMessage(cursor, position.checkpoint, envelope));
    const event = {
      cursor,
      checkpoint,
      previousCheckpoint: position.checkpoint,
      envelope,
      proof: null,
      committedAt: time,
    };

    events.push(event);
    position = { cursor, checkpoint };

    return { envelope, expectedRevision };
  };
  const push = async (inputs: Write[], localAgent = true) => {
    const base = position;
    const operationId = createOperationId(crypto);
    const writes = [];

    for (const input of inputs) {
      const write = await append(input);

      writes.push(write);
    }

    const protocol = 2;
    const body = syncBatchBody({ protocol, operationId, head: base, writes });
    const bodyHash = await verifier.digest(JSON.stringify(body));
    const { signature, epoch } = await devices.signAction(identity, {
      key,
      target: key.scope,
      epoch: head.pin.epoch,
      deviceId,
      operationId,
      action: 'sync',
      bodyHash,
    });

    events.at(-1)!.proof = { deviceId, operationId, epoch, signature, localAgent, protocol, count: inputs.length };

    return position;
  };
  const membership = (revoked?: boolean) => {
    const registry = rosterSchema.parse({
      key,
      epoch: head.pin.epoch,
      phase: 'ready',
      membership: { ownerId, records },
      devices: [{ ...keys, ownerId, id: deviceId, localAgent: true, revokedAt: revoked ? time : null }],
    });

    return { registry, verified: { head, records: [...records] } };
  };
  const reader = ({ corrupt, floor = zero, pages }: FixtureOptions = {}) => {
    const readConflict = vi
      .fn<() => Promise<SyncActivityPage>>()
      .mockRejectedValue(new HttpErrorResponse({ status: 409, error: { error: 'sync_checkpoint_conflict' } }));
    const read = vi.fn(async (after: number | null) => {
      if (after !== null && after < floor.cursor) {
        return readConflict();
      }

      return pages
        ? pages.shift()!
        : {
            floor,
            events: events.slice(after ?? floor.cursor, (after ?? floor.cursor) + pageSize),
          };
    });
    const open = vi.fn(async (envelope: DataEnvelope) => {
      if (corrupt) {
        throw new Error('synthetic_corrupt');
      }

      if (!contentKey) {
        return clear.get(envelope.nonce)!;
      }

      const plaintext = await cipher.open(contentKey, envelope.context, envelope);

      return new TextDecoder().decode(plaintext);
    });

    return { read, open, crypto };
  };
  const project = async (options?: FixtureOptions) => {
    const loaded = await readPersonalActivity(position, membership(options?.revoked), {
      ...reader(options),
      signal: new AbortController().signal,
    });

    return loaded.activity;
  };
  const advanceEpoch = async () => {
    const peerIdentity = await devices.createIdentity();
    const peerKeys = await devices.publicKeys(peerIdentity);
    const peer = await devices.prove(peerIdentity, {
      format: 'visomi.device-enrollment',
      version: 1,
      key,
      ownerId,
      deviceId: crypto.randomUUID(),
      keys: peerKeys,
      requestId: crypto.randomUUID(),
      challenge: encodeBytes(new Uint8Array(32)),
      expiresAt: time,
    });
    const binding = await membershipRecipient(verifier, peer, key);
    const delivery = {
      format: 'visomi.device-key' as const,
      version: 1 as const,
      algorithm: 'RSA-OAEP-3072-SHA-256' as const,
      binding,
      ciphertext: encodeBytes(new Uint8Array(384)),
    };
    const approval = await devices.signMembership(
      identity,
      {
        ownerId,
        key,
        epoch: head.pin.epoch + 1,
        signer: deviceId,
        previous: head.pin.checkpoint,
        change: { kind: 'approve', memberKind: 'device', proof: peer, delivery },
      },
      head,
    );

    const committed = await verifyMembershipRecord(verifier, approval, head);

    head = committed;
    records.push(approval);
  };

  return { push, project, reader, events, membership, advanceEpoch, position: () => position };
}

const ledgerWrites = (ledger: typeof baseline, expectedRevision = 0) =>
  diffPersonalLedger(undefined, ledger, expectedRevision, () => crypto.randomUUID()).publish;

it('counts a staged import once, then attributes edits and voids to their own publishes', async () => {
  const { push, project } = await fixture();

  await push([...ledgerWrites(baseline)], false);

  const plan = diffPersonalLedger(undefined, posted, 1, () => crypto.randomUUID());
  const root = plan.publish.find(({ objectId }) => objectId === personalLedgerObjectId)!;

  for (const block of plan.publish.filter(({ objectId }) => objectId !== personalLedgerObjectId)) {
    await push([block]);
  }

  await push([root, { objectId: crypto.randomUUID(), text: null }]);

  const edit = editMovement(posted, movement, { note: 'Synthetic correction' });
  const voided = voidMovement(edit, movement);

  await push([...ledgerWrites(edit, 2)]);

  await push([...ledgerWrites(voided, 3)]);

  await push([...ledgerWrites({ ...voided, bootstrapDigest: 'a'.repeat(64) }, 4)]);

  const result = await project({ revoked: true });

  expect(result.saves.map(({ action, device }) => [action.kind, device])).toEqual([
    ['voided', 'unlinked'],
    ['edited', 'unlinked'],
    ['added', 'unlinked'],
  ]);

  expect(result.saves[0].action).toMatchObject({
    kind: 'voided',
    movement: { note: 'Synthetic correction', amountMinor: '25', currency: 'MXN' },
  });

  expect(result.authors.get(activityMovementKey(movement, posted.movements[0]))).toBe('unlinked');
  expect(result.earlierUnavailable).toBe(false);
});

it('shows only a proven save when its prior state is unavailable', async () => {
  const { push, project } = await fixture();
  const floor = await push([...ledgerWrites(baseline)], false);

  await push([...ledgerWrites(posted, 1)]);

  const result = await project({ floor });

  expect(result.saves).toMatchObject([{ action: { kind: 'saved' }, device: 'unnamed' }]);
  expect(result.authors.size).toBe(0);
  expect(result.earlierUnavailable).toBe(true);

  await expect(project({ corrupt: true })).resolves.toMatchObject({ earlierUnavailable: true });
});

it('withholds attribution when compaction removes the start of a signed publish', async () => {
  const { push, project, events } = await fixture();

  await push([{ objectId: crypto.randomUUID(), text: 'Synthetic staged block' }, ...ledgerWrites(posted)]);

  const { cursor, checkpoint } = events[0];
  const result = await project({ floor: { cursor, checkpoint } });

  expect(result.saves).toEqual([]);
  expect(result.authors.size).toBe(0);
  expect(result.earlierUnavailable).toBe(true);
});

it('withholds attribution for forged proofs and refuses a history outside the replica pin', async () => {
  const { push, project, events } = await fixture();

  await push([...ledgerWrites(posted)]);

  events.at(-1)!.proof!.signature = encodeBytes(new Uint8Array(64));

  await expect(project()).resolves.toMatchObject({ saves: [], earlierUnavailable: true });

  await expect(project({ pages: [{ floor: zero, events: [] }] })).rejects.toThrow();

  await expect(project({ pages: [{ floor: zero, events: null }] })).rejects.toThrow();

  await expect(
    project({
      pages: [{ floor: zero, events: [{ ...events[0], checkpoint: encodeBytes(new Uint8Array(32)) }] }],
    }),
  ).rejects.toThrow();
});

it('shares a first read on demand, reads only new events while open, and restarts for a new epoch', async () => {
  const f = await fixture({ encrypted: true });

  await f.push([...ledgerWrites(baseline)], false);

  await f.push([...ledgerWrites(posted, 1)]);

  const reader = f.reader();
  const cursor = signal(f.position().cursor);
  const unlocked = signal<AbortController | null>(new AbortController());
  const epoch = signal(1);
  const lifetime = new AbortController().signal;
  const session = new AbortController();
  const full = signal(true);
  const unlinked = signal(false);
  const load = vi.fn((abort: AbortSignal, previous?: ActivityCheckpoint) =>
    readPersonalActivity(f.position(), f.membership(unlinked()), { ...reader, signal: abort }, previous),
  );

  TestBed.configureTestingModule({
    providers: [
      PersonalActivityState,
      { provide: Session, useValue: { full } },
      {
        provide: VaultWorkspace,
        useValue: {
          target: signal(f.membership().registry.key.scope),
          privateResource: {
            membership: () => {
              epoch();

              return f.membership(unlinked());
            },
            verifiedCursor: cursor,
            personalActivityAccess: () => {
              const active = unlocked();

              return (
                active && {
                  signal: lifetime,
                  unlocked: active.signal,
                  session: session.signal,
                  epoch: epoch(),
                  generation: 1,
                  load,
                }
              );
            },
          },
        },
      },
    ],
  });
  const activity = TestBed.inject(PersonalActivityState);

  TestBed.tick();
  expect(activity.visible()).toBe(true);
  expect(activity.history()?.authors).toBeUndefined();
  expect(reader.read).not.toHaveBeenCalled();
  expect(reader.open).not.toHaveBeenCalled();

  const closeActivity = activity.watch();
  const closeRevision = activity.watch();

  TestBed.tick();
  expect(activity.loading()).toBe(true);

  await vi.waitFor(() => expect(activity.history()?.saves).toHaveLength(1));

  expect(reader.read.mock.calls).toEqual([[null]]);
  expect(reader.open).toHaveBeenCalledTimes(3);

  reader.read.mockClear();
  reader.open.mockClear();
  const previousCursor = f.position().cursor;
  const next = editMovement(posted, movement, { note: 'Synthetic second save' });

  await f.push([...ledgerWrites(next, 2)]);

  cursor.set(f.position().cursor);
  TestBed.tick();

  await vi.waitFor(() => expect(activity.history()?.saves).toHaveLength(2));

  expect(reader.read.mock.calls).toEqual([[previousCursor]]);
  expect(reader.open).toHaveBeenCalledTimes(2);

  reader.read.mockClear();
  reader.open.mockClear();

  await f.advanceEpoch();

  epoch.set(2);
  TestBed.tick();

  await vi.waitFor(() => expect(activity.history()?.saves).toHaveLength(2));

  expect(reader.read.mock.calls).toEqual([[null], [previousCursor]]);
  expect(reader.open).toHaveBeenCalledTimes(5);

  const checkpoint = await load.mock.results.at(-1)!.value;

  reader.read.mockClear();
  reader.open.mockClear();
  unlocked()!.abort();
  unlocked.set(null);
  cursor.set(4);
  TestBed.tick();
  expect(activity.history()).toBeNull();
  expect(activity.loading()).toBe(false);
  expect(reader.read).not.toHaveBeenCalled();
  expect(reader.open).not.toHaveBeenCalled();
  closeActivity();
  closeRevision();

  unlinked.set(true);
  unlocked.set(new AbortController());
  cursor.set(f.position().cursor);

  let complete: (value: ActivityCheckpoint) => void;
  const late = new Promise<ActivityCheckpoint>((resolve) => {
    complete = resolve;
  });

  load.mockReturnValueOnce(late);

  const leave = activity.discover();

  TestBed.tick();
  expect(activity.visible()).toBe(false);
  expect(activity.loading()).toBe(true);

  leave();
  expect(load.mock.calls.at(-1)?.[0].aborted).toBe(true);

  complete!(checkpoint);

  await late;

  expect(activity.history()).toBeNull();

  const leaveAgain = activity.discover();

  TestBed.tick();

  await vi.waitFor(() => expect(activity.visible()).toBe(true));

  expect(activity.history()?.saves[0].device).toBe('unlinked');

  session.abort();
  full.set(false);

  expect(activity.history()).toBeNull();
  expect(activity.visible()).toBe(false);
  leaveAgain();
});

it('resumes after failure or cancellation, and rebuilds when the retained floor moves', async () => {
  const f = await fixture({ pageSize: 1 });
  const floor = await f.push([...ledgerWrites(baseline)], false);

  await f.push([...ledgerWrites(posted, 1)]);

  const read = (
    reader: ReturnType<typeof f.reader>,
    abort = new AbortController().signal,
    previous?: ActivityCheckpoint,
  ) => readPersonalActivity(f.position(), f.membership(), { ...reader, signal: abort }, previous);
  const before = await read(f.reader());
  const beforeCursor = f.position().cursor;
  const update = editMovement(posted, movement, { note: 'Synthetic in-flight edit' });

  await f.push([...ledgerWrites(update, 2)]);

  await f.push([...ledgerWrites(voidMovement(update, movement), 3)]);

  const updatedCursor = f.position().cursor;
  const controller = new AbortController();
  const interrupted = f.reader();
  const fetch = interrupted.read.getMockImplementation()!;

  interrupted.read.mockImplementation(async (after) => {
    if (after === beforeCursor + 2) {
      controller.abort();
    }

    return fetch(after);
  });

  await expect(read(interrupted, controller.signal, before)).rejects.toMatchObject({ name: 'AbortError' });

  expect(interrupted.read.mock.calls).toEqual([[beforeCursor], [beforeCursor + 1], [beforeCursor + 2]]);
  expect(interrupted.open).toHaveBeenCalledTimes(2);
  expect(before.activity.saves).toHaveLength(1);

  const failed = f.reader();

  failed.read.mockRejectedValueOnce(new Error('synthetic_unavailable'));

  await expect(read(failed, undefined, before)).rejects.toThrow('synthetic_unavailable');

  const resumed = await read(failed, undefined, before);

  expect(failed.read.mock.calls).toEqual([
    [beforeCursor],
    [beforeCursor],
    [beforeCursor + 1],
    [beforeCursor + 2],
    [beforeCursor + 3],
  ]);

  expect(failed.open).toHaveBeenCalledTimes(3);
  expect(resumed.activity.saves).toHaveLength(3);

  const compacted = f.reader({ floor });
  const rebuilt = await read(compacted, undefined, resumed);

  expect(compacted.read.mock.calls).toEqual([[updatedCursor], [null], [2], [3], [4], [5], [6]]);
  expect(compacted.open).toHaveBeenCalledTimes(6);
  expect(rebuilt.activity.saves.at(-1)?.action.kind).toBe('saved');
  expect(rebuilt.activity.earlierUnavailable).toBe(true);
});

it('measures the first load of 1,000 synthetic encrypted signed publishes', async () => {
  const f = await fixture({ encrypted: true, pageSize: 25 });

  for (let i = 0; i < 1000; i++) {
    await f.push([...ledgerWrites(editMovement(posted, movement, { note: `Synthetic save ${i}` }), i)]);
  }

  const reader = f.reader();
  const membership = f.membership();
  const started = performance.now();
  const { activity } = await readPersonalActivity(f.position(), membership, {
    ...reader,
    signal: new AbortController().signal,
  });
  const duration = performance.now() - started;

  expect(reader.read).toHaveBeenCalledTimes(80);
  expect(reader.open).toHaveBeenCalledTimes(2000);
  expect(activity.saves).toHaveLength(1000);

  if (process.env['MEASURE_PERSONAL_ACTIVITY']) {
    // The fixture uses a local reader and real Web Crypto for signing, hashing and decryption.
    console.info(`First Personal activity load: ${duration.toFixed(1)} ms, 80 pages, 2,000 decryptions`);
  }
}, 90_000);
