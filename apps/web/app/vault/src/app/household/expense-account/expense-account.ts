import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { maxHouseholdLabelLength } from '@nive/household';
import { Field, Input } from '@nive/web-angular/ui';

@Component({
  selector: 'app-household-expense-account',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-w-0' },
  imports: [Field, Input],
  template: `
    <app-field
      [control-id]="controlId()"
      label="Account label (optional)"
      i18n-label="@@householdAccountOptional"
      description="Everyone in the Household can see this label."
      i18n-description="@@householdAccountVisibility"
      #field="appField"
    >
      <input
        #account
        appUI
        [id]="controlId()"
        name="account"
        [attr.list]="controlId() + '-suggestions'"
        [attr.aria-describedby]="field.describedBy()"
        [attr.maxlength]="limit"
        autocomplete="off"
        [value]="value()"
        (input)="changed.emit(account.value)"
      />

      <datalist [id]="controlId() + '-suggestions'">
        @for (name of suggestions(); track name) {
          <option [value]="name"></option>
        }
      </datalist>
    </app-field>
  `,
})
export class HouseholdExpenseAccount {
  protected readonly limit = maxHouseholdLabelLength;

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly controlId = input.required<string>({ alias: 'control-id' });
  readonly value = input('');
  readonly suggestions = input<readonly string[]>([]);
  readonly changed = output<string>();
}
