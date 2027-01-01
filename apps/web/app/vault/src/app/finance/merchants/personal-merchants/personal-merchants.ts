import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { changePersonalMerchants } from '@nive/finance';

import { VaultWorkspace } from '../../../db/vault-workspace';
import { LedgerChanges } from '../../personal/ledger-changes';
import { LedgerStore } from '../../personal/ledger-store';
import { ledgerCurrencyDisplay } from '../../personal/ledger-view';
import { topicRoute } from '../../personal/personal-route';
import { personalMerchantDirectory } from '../merchant-adapters';
import { MerchantDirectory } from '../merchant-directory/merchant-directory';
import { merchantDirectoryVisible, merchantDirectoryWritable, type MerchantSave } from '../merchant-view';

@Component({
  selector: 'app-personal-merchants',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MerchantDirectory],
  template: `
    @if (directory(); as data) {
      <app-merchant-directory
        space="personal"
        [directory]="data"
        [currency-display]="currencyDisplay()"
        [screen]="route.view()"
        [fragment]="route.id()"
        [visible]="visible()"
        [editable]="editable()"
        [save]="save"
      />
    }
  `,
})
export class PersonalMerchants {
  private readonly store = inject(LedgerStore);
  private readonly workspace = inject(VaultWorkspace);
  private readonly changes = inject(LedgerChanges);

  protected readonly directory = computed(() => {
    const ledger = this.store.ledger();

    return ledger && personalMerchantDirectory(ledger);
  });
  protected readonly currencyDisplay = computed(() => ledgerCurrencyDisplay(this.store.ledger()));
  protected readonly visible = computed(() => merchantDirectoryVisible(this.directory()?.merchants ?? []));
  protected readonly editable = computed(() =>
    merchantDirectoryWritable(Boolean(this.workspace.canWriteObject()) && !this.changes.busy()),
  );

  protected readonly route = topicRoute();

  protected readonly save: MerchantSave = (change, id, expected, beforeWrite) => {
    if (!this.editable() || this.directory() !== expected) {
      throw new Error('merchant_conflict');
    }

    const snapshot = this.store.ledger();

    return this.store.update(
      (ledger) => {
        if (ledger !== snapshot) {
          throw new Error('merchant_conflict');
        }

        return changePersonalMerchants(ledger, change, id);
      },
      undefined,
      this.store.revision(),
      beforeWrite,
    );
  };
}
