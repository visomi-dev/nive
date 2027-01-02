import {
  VaultError,
  keyDomainId,
  localEncryptionLimit,
  type EncryptionReservation,
  type WrappingContext,
} from '@visomi-stack/shared-db';

import type { EncryptionUsage } from '../db/replica-memory';
import type { IndexedDbVaultStorage } from '../db/vault-storage';

type ReservationStorage = Pick<IndexedDbVaultStorage, 'reserveEncryption'> &
  Partial<Pick<IndexedDbVaultStorage, 'reconcileEncryption'>>;

type ReconciledReservation = EncryptionReservation & { current: () => void };

/** The live session retains its reservation floor when IndexedDB is restored underneath it. */
export class WriterReservations {
  private state?: { id: string; highWater: number; reconciled: boolean; usage?: EncryptionUsage };

  constructor(private readonly storage: ReservationStorage) {}

  begin({ ownerId, key }: WrappingContext, usage?: EncryptionUsage): void {
    const id = keyDomainId(ownerId, key);
    const highWater = this.state?.id === id ? this.state.highWater : 0;

    this.state = { id, highWater, reconciled: false, usage };
  }

  attachUsage(usage?: EncryptionUsage): void {
    if (this.state) {
      this.state.usage = usage;
    }
  }

  pause(): void {
    if (this.state) {
      this.state = { ...this.state, reconciled: false };
    }
  }

  async reconcile(accepted: number, current: () => void): Promise<void> {
    const state = this.state;

    if (!state || !this.storage.reconcileEncryption || !Number.isSafeInteger(accepted) || accepted < 0) {
      throw new VaultError('writer-sync-required');
    }

    const floor = Math.max(accepted, state.highWater);
    const used = await (state.usage
      ? this.storage.reconcileEncryption(state.id, floor, state.usage)
      : this.storage.reconcileEncryption(state.id, floor));

    current();

    if (state !== this.state) {
      throw new VaultError('stale-operation');
    }

    state.highWater = Math.max(state.highWater, used);
    state.reconciled = true;
  }

  async reserve(id: string, localUsage?: EncryptionUsage): Promise<(() => void) | undefined> {
    const state = this.state;
    const reservation = this.reservation(id);
    const usage = localUsage ?? state?.usage;

    try {
      await (usage
        ? this.storage.reserveEncryption(id, localEncryptionLimit, reservation, usage)
        : this.storage.reserveEncryption(id, localEncryptionLimit, reservation));
    } catch (error) {
      if (state === this.state && error instanceof VaultError && error.code === 'writer-sync-required') {
        this.pause();
      }

      throw error;
    }

    return reservation?.current;
  }

  private reservation(id: string): ReconciledReservation | undefined {
    const state = this.state;

    if (!state) {
      return undefined;
    }

    const current = () => {
      if (state !== this.state || !state.reconciled || state.id !== id) {
        throw new VaultError('writer-sync-required');
      }
    };

    current();

    return {
      minimum: state.highWater,
      reserved: (used) => (state.highWater = Math.max(state.highWater, used)),
      current,
    };
  }
}
