import { ChangeDetectionStrategy, Component, LOCALE_ID, computed, inject, input } from '@angular/core';
import type { Ledger } from '@nive/finance';
import { Text } from '@nive/web-angular/ui';

import { movementFacts } from '../movements/movement-facts';

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-w-0' },
  selector: 'app-movement-history',
  imports: [Text],
  templateUrl: './movement-history.html',
})
export class MovementHistory {
  protected readonly locale = inject(LOCALE_ID);

  readonly entry = input.required<Ledger['movements'][number]>();

  protected readonly revisions = computed(() => this.entry().revisions?.slice().reverse() ?? []);
  protected readonly earlierUnavailable = computed(() => (this.entry().revision ?? 0) > this.revisions().length);

  protected readonly movementFacts = movementFacts;

  readonly ledger = input.required<Pick<Ledger, 'accounts' | 'goals'>>();
}
