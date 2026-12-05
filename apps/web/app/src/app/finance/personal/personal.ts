import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  afterNextRender,
  afterRenderEffect,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import type { ElementRef } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import {
  categorySpending,
  categoryMovements,
  type Ledger,
  formatMoney,
  localWebOrigin,
  movementInput,
  parseMoney,
  validateMovement,
  type Capability,
  type MovementInput,
} from '@nive/finance';

import { BringMovements, type ImportStep } from '../../onboarding/bring-movements/bring-movements';
import { NavigationHeading } from '../../shared/navigation-heading';
import { VaultWorkspace } from '../../db/vault-workspace';
import { vaultWorkspaceProviders } from '../../db/vault-workspace-providers';
import { vaultErrorCode, vaultMessage } from '../../shared/vault/vault-messages';
import { Button, Card, Field, Heading, Input, LinkButton, PinInput, Select, Text } from '../../ui';

import { Accounts } from './accounts/accounts';
import { LedgerChanges } from './ledger-changes';
import { movementName } from './ledger-view';
import { Movements } from './movements/movements';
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
    Accounts,
    Movements,
    ImportReview,
    LocalImport,
    RuntimeInbox,
    BringMovements,
    NavigationHeading,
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
  providers: [...vaultWorkspaceProviders, LedgerStore, LedgerChanges, LocalAgent, Inbox],
  templateUrl: './personal.html',
})
export class PersonalFinance {
  private readonly document = inject(DOCUMENT);
  private readonly destroy = inject(DestroyRef);
  private readonly inbox = inject(Inbox);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);

  private readonly pinControl = viewChild<PinInput>('localPin');

  private readonly vaultFocus = signal(false);
  private readonly params = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });
  private readonly rendered = signal(false);
  private readonly desktop = signal(false);
  private readonly previewEnabled = signal(false);

  private readonly vaultButton = viewChild<ElementRef<HTMLButtonElement>>('vaultButton');

  private initialDetectionStarted = false;

  protected readonly workspace = inject(VaultWorkspace);
  protected readonly store = inject(LedgerStore);
  protected readonly agent = inject(LocalAgent);

  protected readonly importResult = signal<{ accounts: boolean; movements: boolean; budgets: boolean } | null>(null);
  protected readonly busy = signal(false);
  protected readonly feedback = signal<'error' | 'saved' | 'rejected' | null>(null);
  protected readonly vaultNotice = signal('');
  protected readonly pinDraft = signal('');
  protected readonly month = signal('');

  protected readonly usePin = computed(() => this.store.unlockMethod() === 'pin-argon2id');
  protected readonly local = computed(() => this.desktop() && this.previewEnabled());
  protected readonly requested = computed((): ImportStep | null => {
    const value = this.params()?.get('setup');

    return value === 'choose' || value === 'local' || value === 'agent' ? value : null;
  });
  protected readonly webSetup = computed(() => this.params().get('setup') === 'web');
  protected readonly setupDestination = computed(() => (this.webSetup() ? 'web' : this.requested()));
  protected readonly webStep = computed(() => {
    if (!this.webSetup()) {
      return null;
    }

    const ledger = this.store.ledger();

    if (!ledger) {
      return 'vault';
    }

    if (!ledger.accounts.length) {
      return 'account';
    }

    return ledger.movements.length ? 'done' : 'movement';
  });
  protected readonly webStepNumber = computed(() => {
    switch (this.webStep()) {
      case 'account':
        return 2;
      case 'movement':
      case 'done':
        return 3;
      default:
        return 1;
    }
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

    return requested;
  });
  protected readonly offerPreviewPairing = computed(
    () =>
      !this.webSetup() && this.local() && !this.requested() && this.store.ready() && !this.store.ledger()?.runtimeInbox,
  );
  protected readonly showRuntimeInbox = computed(() => {
    const canSetUpAgent = !this.webSetup() && (!this.requested() || this.setup() === 'agent');
    const enrolled = this.store.ledger()?.runtimeInbox;

    return this.local() && (canSetUpAgent || Boolean(enrolled)) && !this.agent.connected();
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
  protected readonly movementName = movementName;

  protected open(event?: Event): void {
    event?.preventDefault();

    void this.handle(async () => {
      const usePin = this.usePin();
      const value = this.pinDraft();
      const pin = usePin ? new TextEncoder().encode(value) : undefined;

      this.pinDraft.set('');
      this.vaultNotice.set('');

      try {
        await this.store.open(pin);

        this.vaultFocus.set(true);
      } catch (error) {
        const code = vaultErrorCode(error);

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

  protected displayAmount(accountId: string, amount: string): string {
    const account = this.store.ledger()?.accounts.find((candidate) => candidate.id === accountId);

    return account ? formatMoney(amount, account.currency) : '';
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
    this.vaultNotice.set('');

    try {
      await action();
    } catch (error) {
      if (vaultErrorCode(error) === 'revision-conflict') {
        this.vaultNotice.set(vaultMessage('revision-conflict'));
      }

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

    this.rendered.set(true);
  });

  private readonly detectOnEntry = effect(() => {
    if (!this.rendered() || this.initialDetectionStarted || this.router.currentNavigation()) {
      return;
    }

    this.initialDetectionStarted = true;
    untracked(() => this.detectVault());
  });

  private readonly finishWebSetup = effect(() => {
    if (this.webStep() === 'done' && !this.workspace.busy()) {
      untracked(() => void this.router.navigate(['/personal'], { replaceUrl: true }));
    }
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
