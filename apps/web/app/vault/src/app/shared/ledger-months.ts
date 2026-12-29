import { Component, input, linkedSignal, output } from '@angular/core';
import { Button, Text } from '@nive/web-angular/ui';
import type { Currency } from '@nive/finance';

import { LedgerDate, LedgerMoney } from '../finance/personal/ledger-view';

type LedgerMonth = {
  month: string;
  totals: { currency: Currency; minor: string }[];
  contribution?: { currency: Currency; minor: string };
};

@Component({
  selector: 'app-ledger-months',
  imports: [Button, Text, LedgerDate, LedgerMoney],
  template: `
    <details
      #disclosure
      class="rounded-xl border border-current/15 px-3"
      [open]="open()"
      (toggle)="open.set(disclosure.open)"
    >
      <summary #toggle class="min-h-11 cursor-pointer py-3 font-semibold" i18n="@@ledgerMonths">Months</summary>

      @if (open()) {
        @if (months().length) {
          <ul class="grid divide-y divide-current/15 pb-2">
            @for (row of months(); track row.month) {
              <li>
                <button
                  appUI
                  type="button"
                  variant="ghost"
                  class="min-h-11! w-full justify-between! gap-x-2 px-1! text-start whitespace-normal"
                  [attr.aria-current]="month() === row.month ? 'date' : null"
                  (click)="choose(toggle, row.month)"
                >
                  <time class="min-w-0" [attr.datetime]="row.month">{{ row.month | ledgerDate: true }}</time>

                  <span class="ms-auto grid min-w-0 gap-1 text-end tabular-nums">
                    @for (total of row.totals; track total.currency) {
                      <span>{{
                        total.minor | ledgerMoney: total.currency : (row.totals.length > 1 ? 'code' : 'own') : true
                      }}</span>
                    }

                    @if (row.contribution; as contribution) {
                      <span class="text-xs" i18n="@@ledgerMonthContributed">
                        Contributions {{ contribution.minor | ledgerMoney: contribution.currency : 'own' : true }}
                      </span>
                    }
                  </span>
                </button>
              </li>
            }
          </ul>
        } @else {
          <p appUI tone="muted" class="pb-3" i18n="@@ledgerMonthsEmpty">No months with transactions yet.</p>
        }
      }
    </details>
  `,
})
export class LedgerMonths {
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly initiallyOpen = input(false, { alias: 'initially-open' });

  protected readonly open = linkedSignal(this.initiallyOpen);

  readonly months = input.required<LedgerMonth[]>();
  readonly month = input.required<string>();
  readonly monthSelected = output<string>();

  protected choose(toggle: HTMLElement, month: string): void {
    this.open.set(false);
    toggle.focus();
    this.monthSelected.emit(month);
  }
}
