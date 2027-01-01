import { ChangeDetectionStrategy, Component, computed, input, output, signal, viewChild } from '@angular/core';
import { maxMerchants, merchantName, normalizedItemName, type Merchant } from '@nive/finance';
import { Button, Dialog, Field, Heading, Input } from '@nive/web-angular/ui';

import type { MerchantSelection } from '../merchant-view';

@Component({
  selector: 'app-merchant-picker',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button, Dialog, Field, Heading, Input],
  templateUrl: './merchant-picker.html',
})
export class MerchantPicker {
  private readonly dialog = viewChild.required(Dialog);

  protected readonly search = signal('');
  protected readonly opened = signal(false);

  readonly merchants = input.required<readonly Merchant[]>();
  protected readonly matches = computed(() => {
    const query = normalizedItemName(this.search());

    return this.merchants().filter(
      ({ archived, name, aliases }) =>
        !archived && [name, ...(aliases ?? [])].some((value) => normalizedItemName(value).includes(query)),
    );
  });
  protected readonly addName = computed(() => {
    const name = merchantName.safeParse(this.search()).data;

    return name &&
      this.merchants().length < maxMerchants &&
      this.matches().every((merchant) => normalizedItemName(merchant.name) !== normalizedItemName(name))
      ? name
      : '';
  });

  protected readonly limit = maxMerchants;

  readonly prefix = input.required<string>();
  readonly selection = input<MerchantSelection>();
  readonly picked = output<MerchantSelection>();

  open(): void {
    this.search.set('');
    this.opened.set(true);
    this.dialog().showModal();
  }

  protected choose(selection: MerchantSelection): void {
    this.dialog().close();
    this.picked.emit(selection);
  }

  protected addLabel(name: string): string {
    return $localize`:@@merchantPickerAdd:Add “${name}:name:”`;
  }
}
