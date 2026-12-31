import { ChangeDetectionStrategy, Component, computed, input, model } from '@angular/core';
import type { HouseholdAccount } from '@nive/household';
import { Field, Select } from '@nive/web-angular/ui';

@Component({
  selector: 'app-household-account-picker',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-w-0' },
  imports: [Field, Select],
  template: `
    <app-field [control-id]="controlId()" [label]="label()">
      <select
        appUI
        #picker
        class="min-h-11"
        [id]="controlId()"
        [name]="name()"
        [required]="required()"
        (change)="value.set(picker.value)"
      >
        <option value="" [selected]="!value()">{{ emptyLabel() }}</option>

        @for (account of choices(); track account.id) {
          <option [value]="account.id" [selected]="account.id === value()">
            @if (account.archived) {
              <ng-container i18n="@@householdAccountArchivedOption">{{ account.name }} (archived)</ng-container>
            } @else {
              {{ account.name }}
            }
          </option>
        }
      </select>
    </app-field>
  `,
})
export class HouseholdAccountPicker {
  readonly accounts = input.required<readonly HouseholdAccount[]>();
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly retainedId = input<string | undefined>(undefined, { alias: 'retained-id' });
  protected readonly choices = computed(() => {
    const retained = this.retainedId();

    return this.accounts().filter(({ id, archived }) => !archived || id === retained);
  });

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly controlId = input.required<string>({ alias: 'control-id' });
  readonly name = input('accountId');
  readonly label = input($localize`:@@householdSharedAccount:Household account`);
  readonly required = input(false);
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly emptyLabel = input($localize`:@@householdAccountNone:No Household account`, { alias: 'empty-label' });
  readonly value = model('');
}
