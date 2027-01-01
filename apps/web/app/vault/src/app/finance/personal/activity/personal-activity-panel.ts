import { DatePipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  LOCALE_ID,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { Button, Text } from '@nive/web-angular/ui';
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';

import type { ActivityAction } from '../../../db/personal-activity';
import { LedgerStore } from '../ledger-store';
import { formatLedgerMoney, ledgerCurrencyDisplay, movementName } from '../ledger-view';

import { PersonalActivityDisclosure } from './personal-activity-disclosure';
import { PersonalActivityState } from './personal-activity-state';

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-personal-activity-panel',
  host: { '[hidden]': '!activity.visible()' },
  templateUrl: './personal-activity-panel.html',
  imports: [ActionRow, Button, DatePipe, PersonalActivityDisclosure, Text],
})
export class PersonalActivityPanel {
  private readonly locale = inject(LOCALE_ID);
  private readonly store = inject(LedgerStore);

  private readonly currencyDisplay = computed(() => ledgerCurrencyDisplay(this.store.ledger()));

  protected readonly activity = inject(PersonalActivityState);

  protected readonly limit = signal(10);

  protected showMore(): void {
    this.limit.update((limit) => limit + 10);
  }

  protected describe(action: ActivityAction): string {
    if (action.kind === 'saved') {
      return $localize`:@@personalActivitySaved:Saved changes`;
    }

    const { movement } = action;
    const amount = formatLedgerMoney(
      movement.amountMinor,
      movement.currency,
      this.locale,
      this.currencyDisplay(),
      true,
    );
    let name = movementName(movement.kind);

    if (movement.note) {
      name = movement.note;
    }

    switch (action.kind) {
      case 'added':
        return $localize`:@@personalActivityAddedMovement:Added ${name}:name:, ${amount}:amount:`;
      case 'edited':
        return $localize`:@@personalActivityEditedMovement:Edited ${name}:name:, ${amount}:amount:`;
      case 'voided':
        return $localize`:@@personalActivityVoidedMovement:Voided ${name}:name:, ${amount}:amount:`;
    }
  }

  private readonly discover = effect((onCleanup) => onCleanup(untracked(() => this.activity.discover())));
}
