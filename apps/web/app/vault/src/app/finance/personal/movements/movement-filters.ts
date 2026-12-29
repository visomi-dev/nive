import { ChangeDetectionStrategy, Component, computed, input, model } from '@angular/core';
import type { Ledger, movementReportKind } from '@nive/finance';
import { Field, Select } from '@nive/web-angular/ui';

import { LedgerDate } from '../ledger-view';

export type MovementSelection = {
  accountId?: string;
  category?: string;
  kind?: ReturnType<typeof movementReportKind>;
};

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-w-0' },
  selector: 'app-movement-filters',
  imports: [LedgerDate, Field, Select],
  templateUrl: './movement-filters.html',
})
export class MovementFilters {
  readonly ledger = input.required<Ledger>();
  readonly month = model('');
  protected readonly months = computed(() => {
    const months = new Set(this.ledger().movements.map(({ movement }) => movement.date.slice(0, 7)));
    const selected = this.month();

    if (selected) {
      months.add(selected);
    }

    return [...months].sort().reverse();
  });

  readonly selection = model<MovementSelection>({});
  protected readonly categories = computed(() => {
    const categories = new Set(this.ledger().movements.flatMap(({ category }) => (category ? [category] : [])));
    const selected = this.selection().category;

    if (selected) {
      categories.add(selected);
    }

    return [...categories].sort();
  });

  protected filter(key: keyof MovementSelection, value: string): void {
    this.selection.update((selection) => ({ ...selection, [key]: value || undefined }));
  }
}
