import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  afterNextRender,
  afterRenderEffect,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import type { ElementRef } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import {
  accountInput,
  addAccount,
  currency,
  categorySpending,
  categoryMovements,
  type Ledger,
  type ImportSource,
  formatMoney,
  localWebOrigin,
  movementInput,
  parseMoney,
  period,
  summarize,
  validateMovement,
  type Capability,
  type MovementInput,
} from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';

import { BringMovements, type ImportStep } from '../../onboarding/bring-movements/bring-movements';
import { NavigationHeading } from '../../shared/navigation-heading';
import { canTryPrf, UnlockCapabilities } from '../../shared/vault/unlock-capabilities';
import { vaultErrorCode, vaultMessage } from '../../shared/vault/vault-messages';
import { Alert, Button, Card, Field, Heading, Input, LinkButton, PinInput, Select, Text } from '../../ui';

import { ImportReview } from './import-review/import-review';
import { Inbox } from './runtime-inbox/inbox';
import { RuntimeInbox } from './runtime-inbox/runtime-inbox';
import { LocalImport } from './local-import/local-import';
import { LedgerStore } from './ledger-store';
import { LocalAgent, type ImportProposal } from './local-agent';

type DetachedReview = {
  proposal: NonNullable<ReturnType<Inbox['movementProposal']>>;
  before: Ledger;
  movement: MovementInput;
};

@Component({
  selector: 'app-personal-finance',
  imports: [
    ImportReview,
    LocalImport,
    RuntimeInbox,
    BringMovements,
    NavigationHeading,
    Alert,
    Button,
    Card,
    Field,
    Heading,
    Input,
    LinkButton,
    PinInput,
    RouterLink,
    Select,
    Text,
  ],
  providers: [LedgerStore, LocalAgent, Inbox],
  templateUrl: './personal.html',
})
export class PersonalFinance {
  private readonly document = inject(DOCUMENT);
  private readonly destroy = inject(DestroyRef);
  private readonly inbox = inject(Inbox);

  private readonly pinControl = viewChild<PinInput>('localPin');

  private readonly vaultFocus = signal(false);
  private readonly pinSetupSelected = signal(false);
  private readonly params = toSignal(inject(ActivatedRoute).queryParamMap);
  private readonly desktop = signal(false);
  private readonly previewEnabled = signal(false);

  private readonly vaultButton = viewChild<ElementRef<HTMLButtonElement>>('vaultButton');

  protected readonly capabilities = inject(UnlockCapabilities);
  protected readonly store = inject(LedgerStore);
  protected readonly agent = inject(LocalAgent);

  protected readonly importResult = signal<{ accounts: boolean; movements: boolean; budgets: boolean } | null>(null);
  protected readonly busy = signal(false);
  protected readonly feedback = signal<'error' | 'saved' | 'rejected' | null>(null);
  protected readonly vaultNotice = signal('');
  protected readonly pinDraft = signal('');
  protected readonly pinConfirmation = signal('');
  protected readonly month = signal('');

  protected readonly canCreateWithPasskey = computed(() => canTryPrf(this.capabilities.prf()));
  protected readonly usePin = computed(() => {
    const creatingWithPin = this.pinSetupSelected() || this.capabilities.prf() === 'unavailable';

    return this.store.unlockMethod() === 'pin-argon2id' || (this.store.configured() === false && creatingWithPin);
  });
  protected readonly local = computed(() => this.desktop() && this.previewEnabled());
  protected readonly requested = computed((): ImportStep | null => {
    const value = this.params()?.get('setup');

    return value === 'choose' || value === 'local' || value === 'agent' ? value : null;
  });
  protected readonly emptyWorkspace = computed(() => {
    const ledger = this.store.ledger();

    return ledger
      ? !ledger.accounts.length && !ledger.movements.length && !ledger.budgets.length
      : this.store.configured() === false;
  });
  protected readonly setup = computed(() => {
    const requested = this.requested();

    if (!this.emptyWorkspace() || this.importResult()) {
      return null;
    }

    return requested === 'agent' && !this.local() ? 'choose' : requested;
  });
  protected readonly showRuntimeInbox = computed(() => {
    const canSetUpAgent = !this.requested() || this.setup() === 'agent';
    const enrolled = this.store.ledger()?.runtimeInbox;

    return this.local() && (canSetUpAgent || Boolean(enrolled)) && !this.agent.connected();
  });
  protected readonly summary = computed(() => {
    const ledger = this.store.ledger();
    const month = period.safeParse(this.month());

    return ledger && month.success ? summarize(ledger, month.data) : null;
  });
  protected readonly movementProposal = computed(() => this.inbox.movementProposal() ?? this.agent.proposal());

  protected readonly reviewed = signal<ReturnType<LocalAgent['review']> | DetachedReview | null>(null);
  protected readonly visibleReview = computed(() => {
    const review = this.reviewed();
    const ledger = this.store.ledger();

    if (!review || !ledger || this.movementProposal() !== review.proposal) {
      return null;
    }

    const movement = review.movement;
    const account = ledger.accounts.find((value) => value.id === movement.accountId);
    const destination =
      movement.kind === 'transfer' ? ledger.accounts.find((value) => value.id === movement.destinationId) : undefined;

    return account ? { movement, account, destination } : null;
  });

  protected readonly evidence = categoryMovements;
  protected readonly spending = categorySpending;
  protected readonly format = formatMoney;
  protected readonly currencies = currency.options;

  protected choosePinSetup(enabled: boolean): void {
    this.pinSetupSelected.set(enabled);
    this.pinDraft.set('');
    this.pinConfirmation.set('');
    this.vaultNotice.set('');
    this.vaultFocus.set(true);
  }

  protected open(event?: Event): void {
    event?.preventDefault();

    void this.handle(async () => {
      const usePin = this.usePin();
      const creating = this.store.configured() === false;
      const value = this.pinDraft();
      const confirmation = this.pinConfirmation();
      const pin = usePin ? new TextEncoder().encode(value) : undefined;

      this.pinDraft.set('');
      this.pinConfirmation.set('');
      this.vaultNotice.set('');

      try {
        if (usePin && creating && value !== confirmation) {
          throw new VaultError('pin-invalid');
        }

        await this.store.open(pin);

        this.vaultFocus.set(true);
      } catch (error) {
        const code = vaultErrorCode(error);

        if (creating && !usePin && code === 'unsupported-prf') {
          this.capabilities.unavailable();
        }

        this.vaultNotice.set(vaultMessage(code));
        this.vaultFocus.set(this.usePin());
      } finally {
        pin?.fill(0);
      }
    });
  }

  protected detectVault(): void {
    void this.handle(() => this.store.detect());
  }

  protected lock(): void {
    this.store.lock();
    this.reviewed.set(null);
    this.importResult.set(null);
    this.feedback.set(null);
    this.vaultNotice.set('');
    this.vaultFocus.set(true);
  }

  protected accountLabel(id: string): string {
    const item = this.store.ledger()?.accounts.find((account) => account.id === id);

    return item ? `${item.name} (${item.currency})` : '';
  }

  protected sourceText(source: ImportSource): string {
    return [source.format.toUpperCase(), source.document, source.sheet, source.row, source.page, source.reference]
      .filter(Boolean)
      .join(' · ');
  }

  protected displayAmount(accountId: string, amount: string): string {
    const account = this.store.ledger()?.accounts.find((candidate) => candidate.id === accountId);

    return account ? formatMoney(amount, account.currency) : '';
  }

  protected movementName(kind: MovementInput['kind']): string {
    switch (kind) {
      case 'income':
        return $localize`:@@personalKindIncome:Income`;
      case 'expense':
        return $localize`:@@personalKindExpense:Expense`;
      case 'transfer':
        return $localize`:@@personalKindTransfer:Transfer`;
    }
  }

  protected connect(event: Event, form: HTMLFormElement): void {
    event.preventDefault();
    const input = new FormData(form);

    const canAuthorize = this.store.ready() && input.has('import');
    const requiresAuthorization = this.setup() === 'agent';

    if (!event.isTrusted || !this.local() || !input.has('consent') || (requiresAuthorization && !canAuthorize)) {
      return;
    }

    const requested: Capability[] = [];

    if (input.has('read')) {
      requested.push('read-summary');
    }

    if (input.has('import')) {
      requested.push('prepare-import');
    }

    if (input.has('prepare')) {
      requested.push('prepare-movement');
    }

    const code = String(input.get('pairing') ?? '');

    form.reset();
    void this.handle(() => this.agent.connect(code, requested));
  }

  protected createAccount(event: Event, form: HTMLFormElement): void {
    event.preventDefault();

    if (!event.isTrusted) {
      return;
    }

    void this.handle(async () => {
      const input = new FormData(form);
      const code = currency.parse(input.get('currency'));
      const account = accountInput.parse({
        name: input.get('name'),
        currency: code,
        openingMinor: parseMoney(String(input.get('opening') ?? ''), code),
      });
      const id = this.document.defaultView!.crypto.randomUUID();

      await this.store.update((ledger) => addAccount(ledger, id, account));

      form.reset();
      this.feedback.set('saved');
    });
  }

  protected review(event: Event, form: HTMLFormElement): void {
    event.preventDefault();

    if (!event.isTrusted) {
      return;
    }

    this.feedback.set(null);
    this.reviewed.set(null);

    try {
      const input = new FormData(form);
      const accountId = input.get('account');
      const account = this.store.ledger()?.accounts.find((candidate) => candidate.id === accountId);

      if (!account) {
        throw new Error('account_missing');
      }

      const kind = input.get('kind');
      const movement = movementInput.parse({
        accountId,
        kind,
        amountMinor: parseMoney(String(input.get('amount') ?? ''), account.currency),
        date: input.get('date'),
        note: input.get('note'),
        ...(kind === 'transfer' ? { destinationId: input.get('destination') } : {}),
      });

      const detached = this.inbox.movementProposal();
      const before = this.store.ledger();

      if (detached && before) {
        this.reviewed.set({ proposal: detached, before, movement: validateMovement(before, movement) });
      } else {
        this.reviewed.set(this.agent.review(movement));
      }
    } catch {
      this.feedback.set('error');
    }
  }

  protected approve(event: Event): void {
    const reviewed = this.reviewed();

    if (reviewed && this.visibleReview() && event.isTrusted) {
      void this.handle(async () => {
        if ('before' in reviewed) {
          await this.inbox.decideMovement(reviewed.proposal, reviewed);
        } else {
          await this.agent.approve(reviewed);
        }

        this.reviewed.set(null);
        this.feedback.set('saved');
      });
    }
  }

  protected approveImport(proposal: ImportProposal, value: { before: Ledger; after: Ledger }): void {
    void this.handle(async () => {
      await this.agent.approveImport(proposal, value.before, value.after);

      this.showImportResult(value);
    });
  }

  protected showImportResult({ before, after }: { before: Ledger; after: Ledger }): void {
    this.importResult.set({
      accounts: JSON.stringify(before.accounts) !== JSON.stringify(after.accounts),
      movements: JSON.stringify(before.movements) !== JSON.stringify(after.movements),
      budgets: JSON.stringify(before.budgets) !== JSON.stringify(after.budgets),
    });
  }

  protected rejectImport(): void {
    void this.handle(() => {
      this.agent.reject();
      this.feedback.set('rejected');
    });
  }

  protected reject(event: Event): void {
    if (event.isTrusted) {
      void this.handle(async () => {
        const detached = this.inbox.movementProposal();

        if (detached) {
          await this.inbox.decideMovement(detached);
        } else {
          this.agent.reject();
        }

        this.reviewed.set(null);
        this.feedback.set('rejected');
      });
    }
  }

  private async handle(action: () => void | Promise<void>): Promise<void> {
    if (this.busy()) {
      return;
    }

    this.busy.set(true);
    this.feedback.set(null);

    try {
      await action();
    } catch {
      this.feedback.set('error');
    } finally {
      this.busy.set(false);
    }
  }

  private async detectAgentPreview(): Promise<void> {
    try {
      const response = await fetch('/api/personal/local-agent', { cache: 'no-store', redirect: 'error' });

      if (response.ok && response.headers.get('content-type')?.includes('application/json')) {
        const config: unknown = await response.json();

        if (!this.destroy.destroyed) {
          this.previewEnabled.set(
            Boolean(config && typeof config === 'object' && 'enabled' in config && config.enabled === true),
          );
        }
      }
    } catch {
      // A missing preview leaves local file import available.
    }
  }

  private readonly initialize = afterNextRender(() => {
    const view = this.document.defaultView;

    if (localWebOrigin(view?.location.origin) && view?.PublicKeyCredential) {
      const desktop = view.matchMedia('(min-width: 48rem) and (any-pointer: fine)');
      const update = () => this.desktop.set(desktop.matches);

      update();
      desktop.addEventListener('change', update);
      this.destroy.onDestroy(() => desktop.removeEventListener('change', update));
      void this.detectAgentPreview();
    }

    const today = new Date();

    this.month.set(`${today.getFullYear().toString()}-${String(today.getMonth() + 1).padStart(2, '0')}`);
    this.detectVault();
  });

  private readonly focusVaultControl = afterRenderEffect({
    write: () => {
      if (!this.vaultFocus() || this.busy()) {
        return;
      }

      const control = this.pinControl() ?? this.vaultButton()?.nativeElement;

      this.vaultFocus.set(false);
      control?.focus();
    },
  });
}
