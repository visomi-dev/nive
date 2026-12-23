import type { MembershipHead, MembershipRecord } from '@visomi-stack/shared-db';

import type { CheckedMembership } from './example-membership';
import { RecoveryEnrollmentStatus } from './recovery-enrollment-status';

const path = '/synthetic-vault';
const ownerId = '00000000-0000-4000-8000-000000000001';
const recoveryOwnerId = '00000000-0000-4000-8000-000000000002';
const ready = 'Your vault backup is ready to use.';
const pending = 'Keep your 12 words until you can check your backup online.';
const keepAll = "Keep all the words you've saved until you check your backup.";
const keep = 'Keep your 12 words and set up a new backup.';
const states = ['unsubmitted', 'unresolved', 'absent', 'revoked', 'no copy', 'ready'] as const;

type Attempt = (typeof states)[number];

beforeEach(() => sessionStorage.clear());
afterEach(() => sessionStorage.clear());

function setup(attempts: Attempt[], phase: 'ready' | 'rotating' = 'ready') {
  const status = new RecoveryEnrollmentStatus(() => sessionStorage);
  const records: MembershipRecord[] = [];
  const members = new Map();
  const devices: { id: string; recoveryCopyAvailable?: true }[] = [];

  attempts.forEach((state, index) => {
    const deviceId = crypto.randomUUID();
    const epoch = state === 'unresolved' ? 4 : 2 + index;
    const next = ['A', 'Q'][index].repeat(43);
    const record = {
      next,
      payload: { ownerId, epoch, change: { kind: 'approve', proof: { deviceId, ownerId: recoveryOwnerId } } },
    } as MembershipRecord;

    status.stage(path, record, state !== 'unsubmitted');

    if (['revoked', 'no copy', 'ready'].includes(state)) {
      records.push(record);
    }

    if (!(state === 'no copy' || state === 'ready')) {
      return;
    }

    members.set(deviceId, { memberKind: 'recovery' });
    devices.push({ id: deviceId, ...(state === 'ready' ? { recoveryCopyAvailable: true } : {}) });
  });

  const head = { pin: { epoch: 3 }, members } as unknown as MembershipHead;
  const roster = { registry: { phase, devices }, verified: { head, records } } as unknown as CheckedMembership;
  const restarted = new RecoveryEnrollmentStatus(() => sessionStorage);

  restarted.resume(path, recoveryOwnerId);

  return { restarted, roster };
}

it.each(states)('reconciles one %s attempt', (state) => {
  const { restarted, roster } = setup([state]);

  expect(restarted.notice()).toContain(state === 'unsubmitted' ? keep : pending);
  restarted.confirm(path, recoveryOwnerId, roster);

  const expected = { unsubmitted: keep, unresolved: pending, absent: keep, revoked: keep, 'no copy': keep, ready };

  expect(restarted.notice()).toContain(expected[state]);
  expect(sessionStorage.length).toBe(Number(state === 'unresolved'));
});

it.each(states.flatMap((first) => states.map((second) => [first, second] as const)))(
  'reconciles %s then %s without discarding words',
  (first, second) => {
    const { restarted, roster } = setup([first, second]);

    expect(restarted.notice()).toBe(keepAll);
    restarted.confirm(path, recoveryOwnerId, roster);
    expect(restarted.notice()).toBe(second === 'ready' ? ready : keepAll);
    expect(sessionStorage.length).toBe(
      Number(second === 'unresolved' || (first === 'unresolved' && second !== 'ready')),
    );

    restarted.resume(path, recoveryOwnerId);
    expect(restarted.notice()).toBe(second === 'ready' ? ready : keepAll);
  },
);

it('keeps the words while a verified backup is in a rotating vault', () => {
  const { restarted, roster } = setup(['ready'], 'rotating');

  restarted.confirm(path, recoveryOwnerId, roster);

  expect(restarted.notice()).toBe(keep);
});
