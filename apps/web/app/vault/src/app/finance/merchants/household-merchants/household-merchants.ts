import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { changeHouseholdMerchants, type HouseholdLedger } from '@nive/household';

import { HouseholdStore } from '../../../household/household-store';
import { householdMerchantDirectory } from '../merchant-adapters';
import { MerchantDirectory } from '../merchant-directory/merchant-directory';
import { merchantDirectoryVisible, merchantDirectoryWritable, type MerchantSave } from '../merchant-view';

@Component({
  selector: 'app-household-merchants',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MerchantDirectory],
  template: `
    <app-merchant-directory
      space="household"
      [directory]="directory()"
      [screen]="view()"
      [fragment]="fragment()"
      [visible]="visible()"
      [editable]="editable()"
      [save]="save"
    >
      <ng-content />
    </app-merchant-directory>
  `,
})
export class HouseholdMerchants {
  private readonly store = inject(HouseholdStore);

  readonly screen = input.required<string>();
  protected readonly view = computed(() => this.screen().split('/')[1] ?? null);

  readonly ledger = input.required<HouseholdLedger>();
  protected readonly directory = computed(() => householdMerchantDirectory(this.ledger()));
  protected readonly visible = computed(() => merchantDirectoryVisible(this.directory()?.merchants ?? []));

  readonly online = input(true);
  protected readonly editable = computed(() => merchantDirectoryWritable(this.online() && this.store.canSave()));

  readonly fragment = input<string | null>(null);

  protected readonly save: MerchantSave = (change, id, expected, beforeWrite) => {
    if (!this.editable() || this.directory() !== expected) {
      throw new Error('merchant_conflict');
    }

    return this.store.save(
      (ledger) => {
        if (!ledger || ledger !== this.ledger()) {
          throw new Error('merchant_conflict');
        }

        return changeHouseholdMerchants(ledger, change, id);
      },
      undefined,
      beforeWrite,
    );
  };
}
