import { Service, inject, signal, type WritableSignal } from '@angular/core';
import { Session } from '@nive/web-angular/auth/session/session';
import { shouldWarnVaultSpace, vaultSpacePercent, type VaultSpaceUsage } from '@visomi-stack/shared-db';

import { vaultPrivatePath, type VaultTarget } from './vault-contracts';

const checkInterval = 3 * 60_000;

type Notice = { checkedAt: number; dismissed: boolean; percent?: number };

@Service()
export class VaultSpaceNotices {
  private readonly session = inject(Session);

  private readonly notices = new WeakMap<AbortSignal, Map<string, WritableSignal<Notice>>>();

  percent(target: VaultTarget) {
    const { dismissed, percent } = this.entry(target)();

    return dismissed ? undefined : percent;
  }

  dismiss(target: VaultTarget) {
    this.entry(target).update((notice) => ({ ...notice, dismissed: true }));
  }

  async check(target: VaultTarget, read: () => Promise<VaultSpaceUsage | undefined>) {
    const entry = this.entry(target);
    const checkedAt = Date.now();

    if (entry().dismissed || checkedAt - entry().checkedAt < checkInterval) {
      return;
    }

    entry.update((notice) => ({ ...notice, checkedAt }));

    try {
      const usage = await read();

      this.publish(entry, checkedAt, usage);
    } catch {
      this.publish(entry, checkedAt, undefined);
    }
  }

  private publish(entry: WritableSignal<Notice>, checkedAt: number, usage: VaultSpaceUsage | undefined) {
    const percent = usage && 'usedBytes' in usage && shouldWarnVaultSpace(usage) ? vaultSpacePercent(usage) : undefined;

    entry.update((notice) => (notice.checkedAt === checkedAt ? { ...notice, percent } : notice));
  }

  private entry(target: VaultTarget) {
    const session = this.session.cancellation();
    let scopes = this.notices.get(session);

    if (!scopes) {
      scopes = new Map();
      this.notices.set(session, scopes);
    }

    const key = vaultPrivatePath(target);
    const existing = scopes.get(key);

    if (existing) {
      return existing;
    }

    const entry = signal<Notice>({ checkedAt: -Infinity, dismissed: false });

    scopes.set(key, entry);

    return entry;
  }
}
