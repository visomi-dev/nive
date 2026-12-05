import {
  ChangeDetectionStrategy,
  Component,
  LOCALE_ID,
  afterRenderEffect,
  computed,
  inject,
  input,
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';
import type { ElementRef } from '@angular/core';
import { FormField, form, maxLength, required, type SchemaFn } from '@angular/forms/signals';
import {
  accountBalances,
  accountInput,
  currency,
  ledgerLabel,
  parseMoney,
  type Currency,
  type FinanceOperation,
} from '@nive/finance';

import { VaultWorkspace } from '../../../db/vault-workspace';
import { Button, Card, Field, Heading, Input, Select, Text } from '../../../ui';
import { LedgerChanges, ledgerChangeError } from '../ledger-changes';
import { LedgerConfirmation } from '../ledger-confirmation';
import { LedgerStore } from '../ledger-store';
import { LedgerDate, LedgerMoney, formatLedgerMoney } from '../ledger-view';

type AccountBalance = ReturnType<typeof accountBalances>[number];
type AccountDraft = { name: string; currency: Currency; opening: string };

const accountForm: SchemaFn<AccountDraft> = (path) => {
  required(path.name);
  maxLength(path.name, 80);
  maxLength(path.opening, 23);
};

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-w-0' },
  selector: 'app-personal-accounts',
  imports: [Button, Card, LedgerDate, Field, FormField, Heading, Input, LedgerConfirmation, LedgerMoney, Select, Text],
  templateUrl: './accounts.html',
})
export class Accounts {
  private readonly store = inject(LedgerStore);
  private readonly changes = inject(LedgerChanges);
  private readonly workspace = inject(VaultWorkspace);
  private readonly locale = inject(LOCALE_ID);

  private readonly confirmation = viewChild.required(LedgerConfirmation);

  private readonly focus = signal<string | null>(null);
  private readonly draft = signal<AccountDraft>({ name: '', currency: 'MXN', opening: '' });

  private readonly rows = viewChildren<ElementRef<HTMLElement>>('row');
  private readonly accountName = viewChild.required<ElementRef<HTMLInputElement>>('accountName');
  private readonly renameInput = viewChild<ElementRef<HTMLInputElement>>('renameInput');

  protected readonly renaming = signal<AccountBalance | null>(null);
  protected readonly nameError = signal('');
  protected readonly amountError = signal('');
  protected readonly renameError = signal('');
  protected readonly saveError = signal('');
  protected readonly saved = signal<'added' | 'updated' | null>(null);

  protected readonly fields = form(this.draft, accountForm);

  protected readonly canWrite = computed(() => this.workspace.canWriteObject() && !this.changes.busy());

  readonly month = input('');
  protected readonly balances = computed(() => {
    const ledger = this.store.ledger();
    const month = this.month();

    if (!ledger) {
      return [];
    }

    const movements = month
      ? ledger.movements.filter(({ movement }) => movement.date.slice(0, 7) <= month)
      : ledger.movements;

    return accountBalances({ ...ledger, movements });
  });

  protected readonly currencies = currency.options;
  protected readonly saving = this.changes.busy;

  protected async createAccount(event: Event): Promise<void> {
    event.preventDefault();

    if (!this.canWrite()) {
      return;
    }

    this.saved.set(null);

    const draft = this.draft();
    const name = ledgerLabel.safeParse(draft.name);
    const code = draft.currency;
    let openingMinor: string | undefined;

    this.nameError.set(name.success ? '' : this.invalidName());
    this.amountError.set('');

    try {
      openingMinor = parseMoney(draft.opening.trim() || '0', code);
    } catch {
      this.amountError.set($localize`:@@personalOpeningInvalid:Enter a valid opening amount for this currency.`);
    }

    if (!name.success || openingMinor === undefined) {
      return;
    }

    const account = accountInput.parse({ name: name.data, currency: code, openingMinor });
    const reference = await this.save({ kind: 'add_account', account });

    if (!reference) {
      return;
    }

    this.fields().reset({ ...draft, name: '', opening: '' });
    this.saved.set('added');
  }

  protected startRename(account: AccountBalance): void {
    this.renameError.set('');
    this.saveError.set('');
    this.renaming.set(account);
  }

  protected cancelRename(id: string): void {
    this.renaming.set(null);
    this.focus.set(id);
  }

  protected async rename(event: Event, formElement: HTMLFormElement, id: string): Promise<void> {
    event.preventDefault();

    const name = ledgerLabel.safeParse(new FormData(formElement).get('name'));

    if (!name.success) {
      this.renameError.set(this.invalidName());

      return;
    }

    const result = await this.save({ kind: 'rename_account', accountId: id, name: name.data });

    if (result) {
      this.cancelRename(id);
    }
  }

  protected async archive(account: AccountBalance): Promise<void> {
    const reference = await this.save({ kind: 'archive_account', accountId: account.id });

    if (reference) {
      this.focus.set(account.id);
    }
  }

  protected renameLabel(name: string): string {
    return $localize`:@@personalRenameLabel:Rename ${name}:account:`;
  }

  protected archiveLabel(name: string): string {
    return $localize`:@@personalArchiveLabel:Archive ${name}:account:`;
  }

  private invalidName(): string {
    return $localize`:@@personalNameInvalid:Enter an account name.`;
  }

  private async save(operation: FinanceOperation) {
    if (!this.canWrite()) {
      return null;
    }

    this.saveError.set('');
    this.saved.set(null);

    try {
      const result = await this.changes.save(operation, (ledger) => {
        if (operation.kind !== 'archive_account') {
          return Promise.resolve(false);
        }

        const account = accountBalances(ledger).find(({ id }) => id === operation.accountId)!;
        const balance = formatLedgerMoney(account.balanceMinor, account.currency, this.locale);

        return this.confirmation().request({
          title: $localize`:@@personalArchiveTitle:Archive account?`,
          description: $localize`:@@personalArchiveDescription:The account and its balance stay visible. You can’t use it for new movements.`,
          lines: [$localize`:@@personalArchiveSummary:${account.name}:account: · ${balance}:balance:`],
          destructive: true,
          action: $localize`:@@personalArchiveAction:Archive account`,
        });
      });

      if (result && operation.kind !== 'add_account') {
        this.saved.set('updated');
      }

      return result ?? null;
    } catch (error) {
      this.saveError.set(ledgerChangeError(error));

      return null;
    }
  }

  private readonly focusAfterAdd = afterRenderEffect({
    write: () => {
      if (this.saved() === 'added') {
        this.accountName().nativeElement.focus();
      }
    },
  });

  private readonly focusControl = afterRenderEffect({
    write: () => {
      const id = this.focus();

      if (id) {
        this.rows()
          .find(({ nativeElement }) => nativeElement.id === id)
          ?.nativeElement.focus();

        this.focus.set(null);
      } else {
        this.renameInput()?.nativeElement.focus();
      }
    },
  });
}
