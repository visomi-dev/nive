import { signal } from '@angular/core';
import { z } from 'zod';
import { membershipPinSchema, type MembershipRecord } from '@visomi-stack/shared-db';

import { vaultStorageKey } from '../shared/storage/local-data';

import type { CheckedMembership } from './example-membership';

const attemptSchema = membershipPinSchema.extend({ deviceId: z.uuid(), submitted: z.boolean() });

export const recoveryBackupReady = () => $localize`:@@vaultRecoveryEnabled:Your vault backup is ready to use.`;

export const keepRecoveryWords = () => $localize`:@@vaultRecoveryKeepWords:Keep your 12 words and set up a new backup.`;

export const recoveryOutcomeUnknown = () =>
  $localize`:@@vaultRecoveryOutcomePending:Keep your 12 words until you can check your backup online.`;

export const keepAllRecoveryWords = () =>
  $localize`:@@vaultRecoveryKeepAllWords:Keep all the words you've saved until you check your backup.`;

export class RecoveryEnrollmentStatus {
  private scope?: string;

  readonly notice = signal('');

  constructor(private readonly storage?: () => Storage | undefined) {}

  resume(path: string, ownerId: string): void {
    const key = this.key(path, ownerId);

    if (this.scope !== key) {
      this.scope = key;
      this.notice.set('');
    }

    const attempts = this.read(key);
    const latest = attempts.at(-1);

    if (latest) {
      this.warn(attempts.length, latest.submitted);
    }
  }

  stage(path: string, record: MembershipRecord, submitted: boolean): void {
    const { change, epoch } = record.payload;

    if (change.kind !== 'approve') {
      return;
    }

    const key = this.key(path, change.proof.ownerId);
    const attempts = this.read(key).filter(({ checkpoint }) => checkpoint !== record.next);

    attempts.push({ checkpoint: record.next, epoch, deviceId: change.proof.deviceId, submitted });
    this.write(key, attempts);
  }

  discardUnsubmitted(path: string, record: MembershipRecord): void {
    const key = this.key(path, record.payload.ownerId);
    const attempts = this.read(key).filter(({ checkpoint, submitted }) => submitted || checkpoint !== record.next);

    this.write(key, attempts);

    if (this.scope === key && !attempts.length) {
      this.notice.set('');
    }
  }

  confirm(path: string, ownerId: string, { registry, verified: { head, records } }: CheckedMembership): void {
    const key = this.key(path, ownerId);
    const attempts = this.read(key);

    const latest = attempts.at(-1);

    if (!latest) {
      return;
    }

    const ready =
      latest.submitted &&
      records.some(({ next }) => next === latest.checkpoint) &&
      head.members.get(latest.deviceId)?.memberKind === 'recovery' &&
      registry.devices.some(({ id, recoveryCopyAvailable }) => id === latest.deviceId && recoveryCopyAvailable);

    const usable = ready && registry.phase === 'ready';

    const unresolved = attempts.some(({ submitted, epoch }) => submitted && epoch > head.pin.epoch);

    if (usable || !unresolved) {
      this.write(key, []);
    }

    if (usable) {
      this.notice.set(recoveryBackupReady());
    } else {
      this.warn(attempts.length, unresolved);
    }
  }

  replaceReady(): void {
    if (this.notice() === recoveryBackupReady()) {
      this.notice.set($localize`:@@vaultRecoveryReplaced:Your new words are ready. The selected backup was removed.`);
    }
  }

  private warn(count: number, unresolved: boolean): void {
    if (count > 1) {
      this.notice.set(keepAllRecoveryWords());

      return;
    }

    this.notice.set(unresolved ? recoveryOutcomeUnknown() : keepRecoveryWords());
  }

  private read(key: string) {
    const raw = this.storage?.()?.getItem(key);

    try {
      return raw ? attemptSchema.array().parse(JSON.parse(raw)) : [];
    } catch {
      return [];
    }
  }

  private write(key: string, attempts: z.infer<typeof attemptSchema>[]): void {
    const store = this.storage?.();

    if (attempts.length) {
      store?.setItem(key, JSON.stringify(attempts));
    } else {
      store?.removeItem(key);
    }
  }

  private key(path: string, ownerId: string): string {
    return vaultStorageKey(`vault-recovery-enrollment:${ownerId}:${path}`);
  }
}
