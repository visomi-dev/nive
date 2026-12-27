import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import type { Ledger } from '@nive/finance';
import { z } from 'zod';

import type { DatabaseHttp } from '../shared/db/http';
import { vaultStorageKey } from '../shared/storage/local-data';

import type { VaultAccessView } from './example-membership';

const week = 7 * 24 * 60 * 60 * 1000;

export const recoveryDeferralStatus = z.strictObject({
  approvedAt: z.iso.datetime().nullable(),
  eligible: z.boolean(),
  serverTime: z.iso.datetime(),
});
const cachedSchema = z.object({
  approvedAt: z.number().nullable(),
  serverTime: z.number(),
  deviceTime: z.number(),
  epoch: z.number().optional(),
  hadBackup: z.boolean(),
  backedUp: z.boolean(),
});

type Status = z.infer<typeof cachedSchema>;
type ServerClock = { serverTime: number; deviceTime: number; tick: number };

// Linking a device opens several screens in a row, each with its own reader. They share one server observation.
const clockSharedFor = 60_000;
const recentClocks = new Map<string, ServerClock>();

export function recoveryDeadline(ledger: Ledger, approvedAt: number, observedAt: number) {
  const expenses = new Set(
    ledger.movements.flatMap(({ id, movement, revisions }) => {
      const original = revisions?.find(({ revision }) => revision === 0)?.movement ?? movement;

      return original.kind === 'expense' ? [id] : [];
    }),
  ).size;

  return { due: observedAt >= approvedAt + week || expenses >= 10, hasExpense: expenses > 0 };
}

export class DeferredRecoveryRequired extends Error {
  override readonly message = $localize`:@@deferredRecoveryWriteBlocked:Save your 12 words before making another change.`;
}

export class DeferredRecovery {
  private readonly state = signal<{ key: string; status: Status } | null>(null);

  private clock?: ServerClock;

  constructor(
    private readonly api: DatabaseHttp,
    private readonly storage: () => Storage | undefined,
  ) {}

  status(path: string, ledger: Ledger) {
    const current = this.state();

    if (current?.key !== path || current.status.backedUp) {
      return null;
    }

    const { approvedAt, serverTime, deviceTime, hadBackup } = current.status;

    if (hadBackup) {
      // The original obligation was met. A revocation prompts for replacement without interrupting work.
      return { due: false, hasExpense: true, replace: true };
    }

    if (approvedAt === null) {
      return null;
    }

    const clock = this.clock;
    const elapsed =
      clock?.serverTime === serverTime && clock.deviceTime === deviceTime
        ? performance.now() - clock.tick
        : Date.now() - deviceTime;
    const estimated = serverTime + Math.max(0, elapsed);

    return { ...recoveryDeadline(ledger, approvedAt, estimated), replace: false };
  }

  readCached(path: string, access: VaultAccessView | null): void {
    const status = this.withRoster(this.cached(path), access);

    if (status) {
      this.state.set({ key: path, status });
    }
  }

  async read(
    path: string,
    access: VaultAccessView | null,
    abortSignal: AbortSignal,
    online: boolean,
    refresh = false,
  ): Promise<void> {
    let status = this.cached(path);

    const calibrate = refresh && this.needsClock(path, status);

    if (online && (!status || calibrate)) {
      const fetched = await this.fetch(path, abortSignal);

      status = fetched;
    }

    abortSignal.throwIfAborted();

    const priorEpoch = this.cached(path)?.epoch ?? 0;

    status = this.withRoster(status, access);

    if (!status) {
      return;
    }

    this.state.set({ key: path, status });

    try {
      const serialized = JSON.stringify(status);

      if ((status.epoch ?? 0) >= priorEpoch && this.storage()?.getItem(recoveryDeferralKey(path)) !== serialized) {
        this.storage()?.setItem(recoveryDeferralKey(path), serialized);
      }
    } catch {
      // The current tab retains the status when browser storage is unavailable.
    }
  }

  private needsClock(path: string, status: Status | undefined): boolean {
    this.clock ??= recentClock(path, status);

    return !this.clock;
  }

  private async fetch(path: string, abortSignal: AbortSignal): Promise<Status | undefined> {
    try {
      const raw = await this.api.vault(`${path}/recovery-deferral`, undefined, abortSignal);
      const { approvedAt, serverTime } = recoveryDeferralStatus.parse(raw);
      const cached = this.cached(path);
      const deviceTime = Date.now();
      const serverMillis = Date.parse(serverTime);

      this.clock = { serverTime: serverMillis, deviceTime, tick: performance.now() };
      recentClocks.set(path, this.clock);

      return {
        ...cached,
        approvedAt: approvedAt === null ? null : Date.parse(approvedAt),
        serverTime: serverMillis,
        deviceTime,
        backedUp: cached?.backedUp ?? false,
        hadBackup: cached?.hadBackup ?? false,
      };
    } catch (error) {
      // Older servers and lost connections leave an unknown cohort uncached.
      if (error instanceof HttpErrorResponse && [0, 404].includes(error.status)) {
        return this.cached(path);
      }

      throw error;
    }
  }

  private withRoster(status: Status | undefined, access: VaultAccessView | null): Status | undefined {
    if (!status || !access) {
      return status;
    }

    const backedUp = hasVerifiedBackup(access);

    return {
      ...status,
      epoch: access.registry.epoch,
      backedUp,
      hadBackup: status.hadBackup || backedUp,
    };
  }

  private cached(path: string): Status | undefined {
    const current = this.state();

    try {
      const raw = this.storage()?.getItem(recoveryDeferralKey(path));

      if (raw) {
        const cached = cachedSchema.parse(JSON.parse(raw));

        if (current?.key !== path || (cached.epoch ?? 0) >= (current.status.epoch ?? 0)) {
          return cached;
        }
      }
    } catch {
      // Fall back to the status already loaded in this tab.
    }

    return current?.key === path ? current.status : undefined;
  }
}

/** A clock applies only to the cached status that recorded it. */
function recentClock(path: string, status: Status | undefined): ServerClock | undefined {
  const clock = recentClocks.get(path);

  return clock &&
    clock.serverTime === status?.serverTime &&
    clock.deviceTime === status.deviceTime &&
    performance.now() - clock.tick < clockSharedFor
    ? clock
    : undefined;
}

export function recoveryDeferralKey(path: string): string {
  return vaultStorageKey(`nive:recovery-deferral:${path}`);
}

export function hasVerifiedBackup(access: VaultAccessView): boolean {
  return access.registry.devices.some(
    ({ id, revokedAt, recoveryCopyAvailable }) =>
      !revokedAt && recoveryCopyAvailable && access.verified.head.members.get(id)?.memberKind === 'recovery',
  );
}
