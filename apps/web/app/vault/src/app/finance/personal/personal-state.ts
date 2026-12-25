import { Service, signal } from '@angular/core';
import type { BudgetPeriod } from '@nive/finance';

import type { MovementSelection } from './movements/movement-filters';

@Service({ autoProvided: false })
export class PersonalState {
  readonly month = signal('');
  readonly selection = signal<MovementSelection>({});
  readonly viewedBudgetPeriod = signal<{ schedule: BudgetPeriod['kind']; day: string | null } | null>(null);
  readonly importedPeriod = signal<BudgetPeriod | null>(null);

  clear(): void {
    this.month.set('');
    this.selection.set({});
    this.viewedBudgetPeriod.set(null);
    this.importedPeriod.set(null);
  }
}
