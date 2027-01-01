import { ChangeDetectionStrategy, Component, LOCALE_ID, computed, inject, input } from '@angular/core';
import type { Ledger } from '@nive/finance';
import { Button, Text } from '@nive/web-angular/ui';

import { activityMovementKey } from '../../../db/personal-activity';
import { PersonalActivityState } from '../activity/personal-activity-state';
import { activityDeviceLabel, ledgerCurrencyDisplay } from '../ledger-view';
import { movementFacts } from '../movements/movement-facts';

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-w-0' },
  selector: 'app-movement-history',
  imports: [Button, Text],
  templateUrl: './movement-history.html',
})
export class MovementHistory {
  protected readonly locale = inject(LOCALE_ID);
  protected readonly activity = inject(PersonalActivityState, { optional: true });

  readonly entry = input.required<Ledger['movements'][number]>();
  protected readonly revisions = computed(() => this.entry().revisions?.slice().reverse() ?? []);
  protected readonly earlierUnavailable = computed(() => (this.entry().revision ?? 0) > this.revisions().length);
  protected readonly authors = computed(() => this.activity?.history()?.authors);

  readonly ledger = input.required<Pick<Ledger, 'accounts' | 'goals'>>();

  protected readonly currencyDisplay = computed(() => ledgerCurrencyDisplay(this.ledger()));

  protected readonly movementFacts = movementFacts;
  protected readonly activityKey = activityMovementKey;
  protected readonly deviceLabel = activityDeviceLabel;
}
