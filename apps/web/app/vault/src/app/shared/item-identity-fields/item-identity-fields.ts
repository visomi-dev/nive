import { ChangeDetectionStrategy, Component, input, output, viewChild, type ElementRef } from '@angular/core';
import { Field, Input } from '@nive/web-angular/ui';

@Component({
  selector: 'app-item-identity-fields',
  imports: [Field, Input],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'grid min-w-0 gap-3' },
  template: `
    <app-field [control-id]="prefix() + '-name'" label="Item name" i18n-label="@@householdPurchaseItemName">
      <input
        appUI
        #nameField
        [id]="prefix() + '-name'"
        name="name"
        [value]="name()"
        [attr.maxlength]="nameLimit()"
        [required]="nameRequired()"
        (input)="nameEdited.emit(nameField.value)"
      />
    </app-field>

    <div class="grid min-w-0 gap-3 min-[370px]:grid-cols-2">
      <app-field [control-id]="prefix() + '-quantity'" label="Quantity" i18n-label="@@householdPurchaseQuantity">
        <input
          appUI
          #quantityField
          [id]="prefix() + '-quantity'"
          name="quantity"
          inputmode="decimal"
          maxlength="10"
          [value]="quantity()"
          (input)="quantityEdited.emit(quantityField.value)"
        />
      </app-field>
      <ng-content />
    </div>
  `,
})
export class ItemIdentityFields {
  private readonly nameField = viewChild.required<ElementRef<HTMLInputElement>>('nameField');

  readonly prefix = input.required<string>();
  readonly name = input('');
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly nameLimit = input.required<number>({ alias: 'name-limit' });
  readonly quantity = input('1');
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly nameRequired = input(false, { alias: 'name-required' });
  readonly nameEdited = output<string>();
  readonly quantityEdited = output<string>();

  focusName(): void {
    this.nameField().nativeElement.focus();
  }
}
