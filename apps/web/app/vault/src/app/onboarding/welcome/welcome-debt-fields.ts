import { ChangeDetectionStrategy, Component, computed, input, signal, viewChild, type ElementRef } from '@angular/core';
import { formatMoney } from '@nive/finance';
import { Field, Input } from '@nive/web-angular/ui';

import { AccountProfileFields } from '../../finance/personal/accounts/account-profile-fields';

import { debtOwedMinor, welcomeDebtAccount, type DebtProfile, type WelcomeDebtAccount } from './welcome-debt';

@Component({
  selector: 'app-welcome-debt-fields',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'grid min-w-0 gap-4' },
  imports: [AccountProfileFields, Field, Input],
  template: `
    <app-field
      class="max-w-xs"
      control-id="welcome-debt-owed"
      label="Outstanding balance (MXN)"
      i18n-label="@@guidedDebtBalance"
      [manual-error]="error()"
      data-show-error
      #balanceField="appField"
    >
      <input
        #owed
        appUI
        id="welcome-debt-owed"
        inputmode="decimal"
        autocomplete="off"
        required
        [value]="initialBalance()"
        [attr.aria-describedby]="balanceField.describedBy()"
        [attr.aria-invalid]="error() ? 'true' : null"
        (input)="error.set('')"
      />
    </app-field>

    <app-account-profile-fields
      prefix="welcome-debt-profile"
      currency="MXN"
      [subtype]="subtype()"
      [profile]="review()?.profile"
    />
  `,
})
export class WelcomeDebtFields {
  private readonly terms = viewChild.required(AccountProfileFields);

  private readonly owed = viewChild.required<ElementRef<HTMLInputElement>>('owed');

  protected readonly error = signal('');

  readonly review = input<WelcomeDebtAccount | null>(null);

  protected readonly initialBalance = computed(() => {
    const review = this.review();

    return review ? formatMoney(review.openingMinor.slice(1), 'MXN') : '';
  });

  readonly subtype = input.required<DebtProfile['subtype']>();

  read(): WelcomeDebtAccount | null {
    const control = this.owed().nativeElement;
    const amount = debtOwedMinor(control.value);

    if (amount === null) {
      this.error.set($localize`:@@guidedDebtBalanceInvalid:Enter your outstanding balance. It must be above zero.`);
      control.focus();

      return null;
    }

    return welcomeDebtAccount(this.terms().readProfile(), this.subtype(), amount);
  }
}
