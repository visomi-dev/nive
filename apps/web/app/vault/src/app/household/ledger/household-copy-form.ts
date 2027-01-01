import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';
import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  LOCALE_ID,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import {
  HouseholdCapacityError,
  householdAccountSchema,
  maxHouseholdLabelLength,
  HouseholdReadOnly,
  HouseholdStorageLimit,
  requireWritableHousehold,
  checkHouseholdCopyCapacity,
  copyHouseholdEntries,
  householdCopyDestination,
  householdCopyEntries,
  isCopyKind,
  linkHouseholdCopies,
  prepareHouseholdCopies,
  releaseHouseholdCopyReservations,
  sameHousehold,
  type HouseholdCopyDestination,
  type HouseholdCopyKind,
} from '@nive/household';
import { merchantWritesEnabled } from '@nive/finance';
import { Button, Heading, Input, Select, Text } from '@nive/web-angular/ui';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';

import { copyMerchantChoice, copyMerchantOption, type MerchantChoice } from '../../finance/merchants/merchant-view';
import { injectFinanceSaveFeedback } from '../../finance/finance-save-notice';
import type { VaultTarget } from '../../db/vault-contracts';
import { householdVaultScope } from '../../db/vault-resource';
import { VaultWorkspace } from '../../db/vault-workspace';
import { vaultWorkspaceProviders } from '../../db/vault-workspace-providers';
import { LedgerStore } from '../../finance/personal/ledger-store';
import { LedgerDate, LedgerMoney, ledgerCurrencyDisplay } from '../../finance/personal/ledger-view';
import { VaultUnlock } from '../../vault/unlock/vault-unlock';
import { HouseholdDirectoryState } from '../household-directory';
import { HouseholdAccountPicker } from '../account-picker/account-picker';
import { HouseholdExpenseAccount } from '../expense-account/expense-account';
import { HouseholdStore } from '../household-store';

import { householdEntryValidationError } from './household-entry-form';
import { householdCapacityFull, householdStorageLimitMessage } from './household-capacity-message';

@Component({
  selector: 'app-household-copy-form',
  imports: [
    WelcomeArt,
    Button,
    Heading,
    Input,
    HouseholdExpenseAccount,
    HouseholdAccountPicker,
    LedgerDate,
    LedgerMoney,
    NavigationHeading,
    NgTemplateOutlet,
    Select,
    Text,
    VaultUnlock,
  ],
  providers: [...vaultWorkspaceProviders('personal'), LedgerStore, { provide: householdVaultScope, useValue: false }],
  templateUrl: './household-copy-form.html',
})
export class HouseholdCopyForm {
  private readonly locale = inject(LOCALE_ID);
  private readonly directory = inject(HouseholdDirectoryState);
  private readonly householdStore = inject(HouseholdStore);
  private readonly personal = inject(LedgerStore);

  private readonly requested = signal(false);

  readonly target = input.required<VaultTarget>();
  readonly movementId = input<string>();
  protected readonly rows = computed(() => {
    const ledger = this.personal.ledger();
    const only = this.movementId();

    if (!ledger) {
      return [];
    }

    const accounts = new Map(ledger.accounts.map((account) => [account.id, account]));

    return ledger.movements.flatMap((entry) => {
      const { id, movement, pendingHouseholdCopy } = entry;

      if (entry.voided || movement.kind !== 'expense' || (only && id !== only)) {
        return [];
      }

      const account = accounts.get(movement.accountId);
      const reservedElsewhere = pendingHouseholdCopy && !sameHousehold(pendingHouseholdCopy, this.target());

      const suggestedAccount = pendingHouseholdCopy
        ? ''
        : (householdAccountSchema.safeParse(account?.name.slice(0, maxHouseholdLabelLength)).data ?? '');

      return [
        {
          entry,
          currency: account?.currency,
          reservedElsewhere,
          suggestedAccount,
          hasMerchant: Boolean(movement.merchantId),
        },
      ];
    });
  });
  private readonly selection = signal<ReadonlyMap<string, HouseholdCopyKind>>(new Map());

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly initialDestination = input.required<HouseholdCopyDestination>({ alias: 'initial-destination' });

  protected readonly currency = computed(() => this.initialDestination().currency);
  protected readonly selected = computed(() => {
    const id = this.movementId();
    const row = this.rows()[0];
    const selection = this.selection();

    if (
      id &&
      row &&
      !row.entry.householdLink &&
      row.currency === this.currency() &&
      !row.reservedElsewhere &&
      !selection.size
    ) {
      return new Map([[id, row.entry.pendingHouseholdCopy?.kind ?? 'expense']]);
    }

    return selection;
  });
  private readonly accountLabels = computed(() =>
    this.rows().flatMap(({ entry, suggestedAccount }) => {
      if (this.selected().get(entry.id) !== 'expense') {
        return [];
      }

      return [[entry.id, this.accountLabel(entry.id, suggestedAccount).trim()] as const];
    }),
  );

  private readonly saveFeedback = injectFinanceSaveFeedback('household');
  private readonly accountDrafts = signal<ReadonlyMap<string, string>>(new Map());
  private readonly reserved = new Map<string, string>();
  private readonly merchantOptions = signal<ReadonlyMap<string, string>>(new Map());

  private merchantChoices = new Map<string, MerchantChoice>();
  private copies: ReturnType<typeof householdCopyEntries> = [];

  protected readonly workspace = inject(VaultWorkspace);

  protected readonly phase = signal<'personal' | 'household' | 'link'>('personal');
  protected readonly busy = signal(true);
  protected readonly error = signal(false);
  protected readonly capacityError = signal('');

  protected readonly missingMerchantChoice = computed(
    () =>
      merchantWritesEnabled &&
      this.rows().some(
        ({ entry, hasMerchant }) =>
          this.selected().get(entry.id) === 'expense' && this.choiceFor(entry.id, hasMerchant) === undefined,
      ),
  );

  protected readonly receivingAccounts = signal<ReadonlyMap<string, string>>(new Map());
  protected readonly openingError = computed(() =>
    this.rows().some(({ entry }) => {
      const id = this.receivingAccounts().get(entry.id);
      const account = this.initialDestination().accounts.find((item) => item.id === id);

      return this.selected().get(entry.id) === 'contribution' && account && entry.movement.date < account.openingDate;
    }),
  );
  protected readonly currencyDisplay = computed(() =>
    ledgerCurrencyDisplay([...(this.personal.ledger()?.accounts ?? []), { currency: this.currency() }]),
  );

  readonly household = input.required<VaultWorkspace>();
  protected readonly active = computed(() => (this.phase() === 'household' ? this.household() : this.workspace));
  protected readonly ready = computed(() => {
    const workspace = this.active();

    return workspace.vaultReady() && workspace.privateResource.synchronized() && !workspace.privateResource.pending();
  });
  protected readonly invalidAccount = computed(() =>
    this.accountLabels().some(([, value]) => value && !householdAccountSchema.safeParse(value).success),
  );

  protected readonly merchantWritesEnabled = merchantWritesEnabled;
  protected readonly merchantNames = signal<ReadonlyMap<string, string>>(new Map());
  protected readonly receivingLabel = $localize`:@@householdReceivingAccount:Receiving account`;

  readonly merchants = input<readonly { id: string; name: string }[]>([]);
  readonly completed = output<void>();

  protected accountLabel(id: string, suggested: string): string {
    return this.accountDrafts().get(id) ?? suggested;
  }

  protected changeAccountLabel(id: string, value: string): void {
    this.accountDrafts.update((labels) => new Map(labels).set(id, value));
  }

  protected changeReceivingAccount(id: string, accountId: string): void {
    this.capacityError.set('');
    this.receivingAccounts.update((accounts) => new Map(accounts).set(id, accountId));
  }

  protected toggle(id: string, checked: boolean, kind: HouseholdCopyKind): void {
    const next = new Map(this.selected());

    if (checked) {
      next.set(id, kind);
    } else {
      next.delete(id);
    }

    this.selection.set(next);
  }

  protected choose(id: string, kind: string): void {
    if (isCopyKind(kind)) {
      this.toggle(id, true, kind);
    }
  }

  protected chooseMerchant(id: string, value: string): void {
    this.merchantOptions.update((entries) => new Map(entries).set(id, value));
  }

  protected merchantOption(id: string, hasMerchant: boolean): string {
    return copyMerchantOption(this.merchantOptions().get(id), hasMerchant);
  }

  protected nameMerchant(id: string, value: string): void {
    this.merchantNames.update((entries) => new Map(entries).set(id, value));
  }

  protected async save(): Promise<void> {
    const cannotShare =
      this.phase() === 'personal' &&
      (!this.selected().size || this.invalidAccount() || this.openingError() || this.missingMerchantChoice());

    if (this.busy() || this.active().interactiveBusy() || !this.ready() || cannotShare) {
      return;
    }

    this.busy.set(true);
    this.error.set(false);
    this.requested.set(true);
    const feedback = this.saveFeedback(undefined, this.phase() === 'link');

    try {
      if (this.phase() === 'personal') {
        const selected = this.selected();

        this.merchantChoices = this.chosenMerchants(selected);
        const accounts = new Map(this.accountLabels());
        const receiving = new Map(
          [...this.receivingAccounts()].filter(([id, accountId]) => selected.get(id) === 'contribution' && accountId),
        );

        requireWritableHousehold(this.initialDestination(), this.initialDestination().blocksEnabled);

        // Reserve the entry IDs in the personal vault so a retry can find the same household rows.
        await this.personal.update((ledger) => {
          const prepared = prepareHouseholdCopies(ledger, this.target(), this.currency(), selected);
          const copies = householdCopyEntries(prepared, selected);

          checkHouseholdCopyCapacity(this.initialDestination(), copies);

          const pending = new Set(ledger.movements.filter((entry) => entry.pendingHouseholdCopy).map(({ id }) => id));

          for (const { id, copy } of copies) {
            if (!pending.has(id)) {
              this.reserved.set(id, copy.entryId);
            }
          }

          return prepared;
        });

        this.requireSynced();
        this.copies = householdCopyEntries(this.personal.ledger()!, selected, accounts, receiving);

        if (this.copies.length !== selected.size) {
          throw new Error('household_copy_pending');
        }

        this.workspace.releaseView();
        this.phase.set('household');

        await this.household().detectHousehold();
      }

      if (this.phase() === 'household') {
        if (!this.ready()) {
          feedback.reportFailure();

          return;
        }

        await this.saveHousehold(feedback.beforeWrite);

        // Commit the personal link only after the household vault has acknowledged the copy.
        this.requireSynced();
        this.household().releaseView();
        this.phase.set('link');

        await this.workspace.detectPersonal();
      }

      if (this.ready()) {
        await this.personal.update((ledger) => linkHouseholdCopies(ledger, this.copies));

        this.requireSynced();
        this.requested.set(false);
        this.completed.emit();
      } else {
        feedback.reportFailure();
      }
    } catch (error) {
      feedback.reportFailure();

      await this.handleSaveError(error);
    } finally {
      this.busy.set(false);
    }
  }

  protected skip(): void {
    this.completed.emit();
  }

  protected async reopen(): Promise<void> {
    this.busy.set(true);
    this.error.set(false);

    try {
      if (this.phase() === 'household') {
        await this.household().detectHousehold();
      } else {
        await this.workspace.detectPersonal();
      }
    } catch {
      this.error.set(true);
    } finally {
      this.busy.set(false);
    }
  }

  private async handleSaveError(error: unknown): Promise<void> {
    if (error instanceof HouseholdCapacityError) {
      this.capacityError.set(error.capacity.map((entry) => householdCapacityFull(entry, this.locale)).join(' '));
    } else if (error instanceof HouseholdStorageLimit) {
      this.capacityError.set(householdStorageLimitMessage());
    } else if (error instanceof HouseholdReadOnly) {
      this.capacityError.set($localize`:@@householdReadOnly:Update Nive to save changes to your Household.`);
    } else {
      const validation = householdEntryValidationError(error);

      if (!validation) {
        this.error.set(true);

        return;
      }

      this.capacityError.set(validation);
    }

    this.requested.set(false);

    if (this.phase() === 'household') {
      await this.releaseReservations();
    }
  }

  private requireSynced(): void {
    if (!this.ready() || this.active().privateResource.object()?.draft) {
      throw new Error('household_copy_unsynced');
    }
  }

  private async releaseReservations(): Promise<void> {
    // Capacity can change while the vaults switch. Keep reservations for copies already present.
    const ledger = this.householdStore.ledger();

    if (!ledger) {
      return;
    }

    const present = new Set([...ledger.expenses, ...ledger.contributions].map(({ id }) => id));
    const rejected = new Map([...this.reserved].filter(([, entryId]) => !present.has(entryId)));

    this.household().releaseView();
    this.phase.set('personal');

    try {
      await this.workspace.detectPersonal();

      if (rejected.size && this.ready()) {
        await this.personal.update((personal) => releaseHouseholdCopyReservations(personal, rejected));
      }
    } catch {
      // Keep the reserved IDs if the Personal vault can no longer be updated safely.
    }
  }

  private choiceFor(id: string, hasMerchant: boolean) {
    return copyMerchantChoice(this.merchants(), this.merchantOption(id, hasMerchant), this.merchantNames().get(id));
  }

  private chosenMerchants(selected: ReadonlyMap<string, HouseholdCopyKind>): Map<string, MerchantChoice> {
    if (!merchantWritesEnabled) {
      return new Map();
    }

    return new Map(
      this.rows().flatMap(({ entry: { id }, hasMerchant }) => {
        const choice = selected.get(id) === 'expense' ? this.choiceFor(id, hasMerchant) : undefined;

        return choice ? [[id, choice] as const] : [];
      }),
    );
  }

  private async saveHousehold(beforeWrite?: () => void): Promise<void> {
    if (!this.directory.directory()) {
      await this.directory.refresh();
    }

    const target = this.household().target();
    const ledger = this.householdStore.ledger();
    const member = this.directory.directory() ? this.householdStore.currentMemberId() : undefined;

    if (!target || !sameHousehold(target, this.target()) || !member || ledger?.currency !== this.currency()) {
      throw new Error('household_copy_unavailable');
    }

    const description = $localize`:@@householdSharedExpense:Shared expense`;

    const blocksEnabled = this.householdStore.blocksEnabled();

    checkHouseholdCopyCapacity(householdCopyDestination(ledger, blocksEnabled), this.copies);

    const next = copyHouseholdEntries(ledger, member, this.copies, description, {
      blocksEnabled,
      merchantChoices: this.merchantChoices,
    });

    if (next === ledger) {
      beforeWrite?.();

      return;
    }

    if (!this.householdStore.canSave()) {
      throw new Error('household_copy_unavailable');
    }

    await this.householdStore.save(
      (current) => {
        if (current !== ledger) {
          throw new Error('household_copy_stale');
        }

        return next;
      },
      undefined,
      beforeWrite,
    );
  }

  private readonly continueAfterOpen = effect(() => {
    const interrupted = this.error() || this.busy() || this.active().busy();

    if (this.requested() && !interrupted && this.phase() !== 'personal' && this.ready()) {
      untracked(() => void this.save());
    }
  });

  private readonly start = afterNextRender(() => {
    this.household().releaseView();
    void this.reopen();
  });
}
