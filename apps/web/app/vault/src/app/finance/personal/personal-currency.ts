import { Service, computed, inject, signal } from '@angular/core';
import type { Currency, Ledger } from '@nive/finance';
import { Session } from '@nive/web-angular/auth/session/session';

export function singleAccountCurrency(
  accounts: readonly Pick<Ledger['accounts'][number], 'currency'>[],
): Currency | '' {
  const currencies = new Set(accounts.map(({ currency }) => currency));

  return currencies.size === 1 ? (currencies.values().next().value ?? '') : '';
}

@Service()
export class PersonalCurrency {
  private readonly session = inject(Session);

  private readonly selection = signal<{ session: AbortSignal; currency: Currency | '' } | null>(null);

  readonly currency = computed(() => {
    const selection = this.selection();

    return selection?.session === this.session.cancellation() ? selection.currency : '';
  });

  remember(accounts: readonly Pick<Ledger['accounts'][number], 'currency'>[]): void {
    this.selection.set({ session: this.session.cancellation(), currency: singleAccountCurrency(accounts) });
  }
}
