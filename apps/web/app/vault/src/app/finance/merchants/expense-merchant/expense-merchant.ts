import { ChangeDetectionStrategy, Component, computed, input, linkedSignal, model } from '@angular/core';
import { merchantMatcher, type Merchant, type MerchantIssuer } from '@nive/finance';
import { Button, Heading } from '@nive/web-angular/ui';

import { MerchantPicker } from '../merchant-picker/merchant-picker';
import { merchantExpenseSuggestion, type MerchantSelection } from '../merchant-view';

@Component({
  selector: 'app-expense-merchant',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button, Heading, MerchantPicker],
  templateUrl: './expense-merchant.html',
  styles: `
    .expense-merchant-row {
      grid-template-columns: minmax(0, 2fr) minmax(0, 3fr);
      border-block-end: 0;
    }
  `,
})
export class ExpenseMerchant {
  readonly merchants = input.required<readonly Merchant[]>();
  private readonly matcher = computed(() => merchantMatcher(this.merchants()));

  protected readonly dismissed = linkedSignal({
    source: () => this.candidate()?.merchant.id,
    computation: () => false,
  });

  readonly selection = model<MerchantSelection>();

  protected readonly pickedName = computed(() => {
    const choice = this.selection();

    return (
      choice && ('name' in choice ? choice.name : this.merchants().find(({ id }) => id === choice.merchantId)?.name)
    );
  });

  readonly description = input('');
  readonly issuer = input<MerchantIssuer>();
  protected readonly candidate = computed(() => {
    if (this.selection() !== undefined || !(this.description().trim() || this.issuer())) {
      return;
    }

    const match = merchantExpenseSuggestion(this.matcher(), this.description(), this.issuer());
    const merchant = match && this.merchants().find(({ id }) => id === match.merchantId);

    return merchant && { merchant, reason: match.reason };
  });

  readonly prefix = input.required<string>();
  readonly disabled = input(false);

  protected prompt(name: string): string {
    return $localize`:@@merchantSuggestion:Is this from ${name}:name:?`;
  }
}
