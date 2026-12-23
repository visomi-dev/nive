import { signal } from '@angular/core';
import { z } from 'zod';
import { membershipPinSchema, type MembershipRecord } from '@visomi-stack/shared-db';

import type { CheckedMembership } from './example-membership';

const attemptSchema = membershipPinSchema.extend({ deviceId: z.uuid(), submitted: z.boolean() });

export const recoveryBackupReady = () => $localize`:@@vaultRecoveryEnabled:Your vault backup is ready to use.`;

export const keepRecoveryWords = () =>
  $localize`:@@vaultRecoveryKeepWords:Keep all the words you’ve saved and set up a new backup.`;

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

    this.pending(this.read(key));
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

    if (submitted) {
      this.pending(attempts);
    }
  }

  discardUnsubmitted(path: string, record: MembershipRecord): void {
    const key = this.key(path, record.payload.ownerId);
    const attempts = this.read(key);

    this.write(
      key,
      attempts.filter(({ checkpoint, submitted }) => submitted || checkpoint !== record.next),
    );
  }

  confirm(path: string, ownerId: string, { registry, verified: { head, records } }: CheckedMembership): void {
    const key = this.key(path, ownerId);
    const attempts = this.read(key);

    if (!attempts.length) {
      return;
    }

    if (attempts.some(({ submitted, epoch }) => submitted && epoch > head.pin.epoch)) {
      this.pending(attempts);

      return;
    }

    this.write(key, []);

    const ready = attempts.every(
      ({ checkpoint, deviceId, submitted }) =>
        submitted &&
        records.some(({ next }) => next === checkpoint) &&
        head.members.get(deviceId)?.memberKind === 'recovery' &&
        registry.devices.some(({ id, recoveryCopyAvailable }) => id === deviceId && recoveryCopyAvailable),
    );

    if (ready && registry.phase === 'ready') {
      this.notice.set(recoveryBackupReady());
    } else {
      this.keepWords();
    }
  }

  replaceReady(): void {
    if (this.notice() === recoveryBackupReady()) {
      this.notice.set($localize`:@@vaultRecoveryReplaced:Your new words are ready. The selected backup was removed.`);
    }
  }

  private pending(attempts: z.infer<typeof attemptSchema>[]): void {
    if (attempts.length > 1 || attempts.some(({ submitted }) => !submitted)) {
      this.keepWords();
    } else if (attempts.length) {
      this.notice.set(
        $localize`:@@vaultRecoveryOutcomePending:Your backup is pending. Keep the words. Unlock your vault online to check the backup.`,
      );
    }
  }

  private keepWords(): void {
    this.notice.set(keepRecoveryWords());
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
    return `vault-recovery-enrollment:${ownerId}:${path}`;
  }
}
