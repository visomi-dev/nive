import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { MoreOptions } from '@nive/web-angular/shared/more-options/more-options';
import { LoadingStatus } from '@nive/web-angular/ui/feedback/loading-status';
import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import {
  Component,
  afterRenderEffect,
  effect,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import type { ElementRef } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { currency, localCalendarDate, merchantWritesEnabled } from '@nive/finance';
import { createHouseholdLedger, householdMonthSchema, householdSpending } from '@nive/household';
import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';
import {
  LoadingSkeleton,
  Button,
  Card,
  Field,
  Heading,
  Input,
  Link,
  LinkButton,
  Select,
  Text,
} from '@nive/web-angular/ui';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';

import { injectFinanceSaveFeedback } from '../finance/finance-save-notice';
import { HouseholdMerchants } from '../finance/merchants/household-merchants/household-merchants';
import { PersonalCurrency } from '../finance/personal/personal-currency';
import { VaultDevices } from '../vault/devices/vault-devices';
import { HouseholdSaveDeferred, type VaultTarget } from '../db/vault-contracts';
import { VaultWorkspace } from '../db/vault-workspace';
import { householdVaultScope } from '../db/vault-resource';
import { vaultWorkspaceProviders } from '../db/vault-workspace-providers';
import { VaultSpaceNotice } from '../shared/vault/space-notice/space-notice';
import { VaultSyncStatus } from '../shared/vault/vault-sync-status';
import { VaultCeremony } from '../vault/ceremony/vault-ceremony';
import { VaultUnlock } from '../vault/unlock/vault-unlock';
import { PinRetirement } from '../vault/pin-reset/pin-retirement/pin-retirement';
import { PinRecoveryReview } from '../vault/pin-reset/pin-recovery-review/pin-recovery-review';
import { SpendingCharts } from '../shared/spending-charts/spending-charts';
import { KeptChangeReview } from '../shared/kept-change-review/kept-change-review';
import { WorkspaceBackLink } from '../shared/workspace-back-link';

import { HouseholdApi } from './household-api';
import { HouseholdChecklist } from './purchases/household-checklist';
import { HouseholdPurchases } from './purchases/household-purchases';
import { HouseholdStore } from './household-store';
import { HouseholdDirectoryState } from './household-directory';
import { HouseholdAccountView } from './accounts/household-account-view';
import { HouseholdLedgerView } from './ledger/household-ledger-view';
import { HouseholdCopyForm } from './ledger/household-copy-form';
import { householdCopyDestination, type HouseholdCopyDestination } from './ledger/household-copy';
import { HouseholdMembers } from './members/household-members';
import { HouseholdRecovery } from './members/household-recovery';

@Component({
  selector: 'app-household',
  imports: [
    ActionRow,
    MoreOptions,
    LoadingStatus,
    VaultDevices,
    VaultSpaceNotice,
    PinRetirement,
    PinRecoveryReview,
    KeptChangeReview,
    LoadingSkeleton,
    NgTemplateOutlet,
    Button,
    Card,
    Field,
    Heading,
    Input,
    Link,
    LinkButton,
    NavigationHeading,
    RouterLink,
    Select,
    Text,
    HouseholdLedgerView,
    HouseholdMerchants,
    HouseholdAccountView,
    SpendingCharts,
    HouseholdPurchases,
    HouseholdCopyForm,
    HouseholdMembers,
    HouseholdRecovery,
    WorkspaceBackLink,
    WelcomeArt,
    VaultCeremony,
    VaultUnlock,
  ],
  providers: [
    ...vaultWorkspaceProviders('household'),
    HouseholdStore,
    HouseholdChecklist,
    HouseholdDirectoryState,
    HouseholdApi,
    { provide: householdVaultScope, useValue: true },
  ],
  templateUrl: './household.html',
})
export class Household {
  private readonly document = inject(DOCUMENT);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly personalCurrency = inject(PersonalCurrency);
  private readonly checklist = inject(HouseholdChecklist);

  private readonly members = viewChild(HouseholdMembers);
  private readonly purchaseView = viewChild(HouseholdPurchases);

  private readonly params = toSignal(this.route.paramMap, { initialValue: this.route.snapshot.paramMap });

  private readonly heading = viewChild<ElementRef<HTMLHeadingElement>>('heading');
  private readonly householdName = viewChild<ElementRef<HTMLInputElement>>('householdName');
  private readonly profileName = viewChild<ElementRef<HTMLInputElement>>('profileName');

  protected readonly workspace = inject(VaultWorkspace);
  protected readonly store = inject(HouseholdStore);

  protected readonly showProfile = computed(
    () =>
      this.workspace.vaultReady() && !this.store.ledger() && this.store.needsProfile() && this.store.canRenameOwner(),
  );
  private readonly saveFeedback = injectFinanceSaveFeedback('household', () => this.showProfile());

  protected readonly roster = inject(HouseholdDirectoryState);
  protected readonly sync = inject(VaultSyncStatus);

  protected readonly ledgerView = viewChild(HouseholdLedgerView);

  protected readonly fragment = toSignal(this.route.fragment, { initialValue: this.route.snapshot.fragment });
  protected readonly purchaseDay = signal(localCalendarDate());
  protected readonly month = signal(localCalendarDate().slice(0, 7));
  protected readonly discovery = signal<'create' | 'retry' | null>(null);
  protected readonly profileError = signal(false);
  protected readonly hasPasskey = signal(false);
  protected readonly copyTarget = linkedSignal({
    source: () => ({ screen: this.screen(), movement: this.sharedMovementId(), step: this.step() }),
    computation: (): {
      target: VaultTarget;
      destination: HouseholdCopyDestination;
      merchants?: { id: string; name: string }[];
    } | null => null,
  });
  protected readonly deleteFailed = linkedSignal({ source: () => this.screen(), computation: () => false });

  protected readonly screen = computed(() => this.params().get('screen') ?? '');
  protected readonly recurringMonth = linkedSignal(() => {
    if (this.screen() === 'expenses/recurring') {
      return householdMonthSchema.safeParse(this.fragment()).data;
    }

    return undefined;
  });

  protected readonly reviewMemberIds = computed(() =>
    this.roster.directory() ? this.store.activeMembers().map(({ id }) => id) : undefined,
  );
  protected readonly spending = computed(() => {
    const ledger = this.store.ledger();

    return ledger ? householdSpending(ledger) : new Map();
  });
  protected readonly retainedChecklist = computed(() => this.store.retainedChecklist(this.fragment()));
  protected readonly role = computed(() => this.roster.directory()?.role);
  protected readonly phase = computed(() => this.workspace.privateResource.membership()?.registry.phase);
  protected readonly settingsRows = computed(() => {
    const rows = [
      {
        path: 'people',
        label: $localize`:@@householdMembers:Household members`,
        icon: 'M3 20v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2m4 0v-2a4 4 0 0 0-3-4M14 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
      },
    ];

    if (this.roster.canManage()) {
      rows.push({
        path: 'invitations',
        label: $localize`:@@householdInvitations:Invitations`,
        icon: 'M3 5h18v14H3zm0 1 9 6 9-6',
      });
    }

    if (this.phase() === 'ready') {
      rows.push({
        path: 'backup',
        label: $localize`:@@householdFreshRecovery:Household backup`,
        icon: 'm12 2 8 4v6c0 4-4 8-8 10-4-2-8-6-8-10V6zm-3 10 2 2 4-4',
      });
    }

    rows.push({
      path: 'devices',
      label: $localize`:@@menuDevices:Devices`,
      icon: 'M7 3h10v18H7zM11 17h2',
    });

    if (this.role() === 'owner') {
      rows.push({
        path: 'profile',
        label: $localize`:@@householdRename:Your name in the household`,
        icon: 'M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2M16 6a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
      });
    }

    return rows;
  });
  protected readonly sharedMovementId = computed(() =>
    this.screen() === 'expenses/copy' ? (this.fragment() ?? undefined) : undefined,
  );
  protected readonly copyReturnPath = computed(() =>
    this.sharedMovementId() ? '/personal/movements/detail' : '/personal/movements',
  );
  protected readonly canCreateHousehold = computed(
    () => this.workspace.bindingLoaded() && !this.workspace.target() && this.workspace.objectBackups(),
  );
  protected readonly defaultCurrency = computed(() =>
    this.workspace.canResumePersonal() ? this.personalCurrency.currency() : '',
  );

  protected readonly currencies = currency.options;
  protected readonly defaultOwner = $localize`:@@householdRoleOwner:Owner`;

  readonly step = input<'household' | 'household-invite' | 'household-bring'>();
  readonly completed = output<void>();

  readonly onboardingBusy = computed(
    () => this.workspace.busy() || this.discovery() !== null || this.members()?.busy(),
  );
  readonly hideAppNavigation = computed(
    () => this.workspace.canInitialize() || Boolean(this.workspace.privateResource.recovery.passphrase()),
  );
  readonly showVaultSync = computed(
    () => !this.workspace.awaitingHouseholdVerification() && !this.workspace.privateResource.conflict(),
  );
  readonly syncNotice = computed(() =>
    !this.sync.networkOnline() && this.retainedChecklist() ? $localize`:@@vaultSyncOffline:Your data is offline` : '',
  );
  readonly returnPending = computed(() => this.workspace.householdDiscovering());
  readonly returnVault = computed(() => {
    // Keep the return screen attached to this workspace while the access check replaces its controls.
    if (
      this.step() ||
      this.copyTarget() ||
      !this.sync.networkOnline() ||
      this.workspace.retainedHouseholdChecklist() ||
      (this.workspace.privateResource.pending() && !this.workspace.awaitingHouseholdVerification()) ||
      this.workspace.privateResource.recovery.passphrase() ||
      this.workspace.canInitialize()
    ) {
      return null;
    }

    return this.workspace;
  });

  async finishChecklist(): Promise<boolean> {
    await this.checklist.flushBeforeChange();

    return true;
  }

  focusAfterVaultReturn(): void {
    this.focusHeading();
  }

  protected readonly refreshReviewMembers = async () => {
    await this.roster.refresh();

    return this.roster.failure() ? undefined : this.reviewMemberIds();
  };

  protected selectLedgerMonth(month: string): void {
    if (this.recurringMonth() === undefined) {
      this.month.set(month);
    } else {
      this.recurringMonth.set(month);
    }
  }

  protected async deleteHousehold(): Promise<void> {
    if (this.role() !== 'owner') {
      return;
    }

    this.deleteFailed.set(false);

    const deleted = await this.workspace.deleteHousehold();

    if (!deleted) {
      if (this.screen() === 'settings/delete') {
        this.deleteFailed.set(true);
      }

      return;
    }

    this.workspace.releaseView();

    await this.router.navigate(['/household'], { replaceUrl: true });
  }

  protected async discover(setup: boolean): Promise<void> {
    if (this.discovery() || this.workspace.busy()) {
      return;
    }

    this.discovery.set(setup ? 'create' : 'retry');

    try {
      await this.workspace.detectHousehold(setup);
    } finally {
      this.discovery.set(null);
    }
  }

  protected async saveProfile(event: Event, form: HTMLFormElement): Promise<void> {
    event.preventDefault();

    if (!this.store.needsProfile() || !this.store.canSave()) {
      return;
    }

    const fields = new FormData(form);
    const name = fields.get('householdName')?.toString().trim();

    this.profileError.set(false);
    const feedback = this.saveFeedback();

    try {
      await this.store.save(
        (current) => {
          if (current) {
            throw new Error('household_already_configured');
          }

          return createHouseholdLedger(
            currency.parse(fields.get('currency')),
            { id: crypto.randomUUID(), name: String(fields.get('name') ?? '') },
            name?.length ? name : undefined,
          );
        },
        undefined,
        feedback.beforeWrite,
      );

      if (this.step() === 'household' && this.store.ledger()) {
        this.completed.emit();
      }
    } catch (error) {
      feedback.reportFailure(() => this.profileError.set(!(error instanceof HouseholdSaveDeferred)));
    }
  }

  protected lock(): void {
    this.workspace.lock();
    this.profileError.set(false);
  }

  protected finishCopy(): void {
    if (this.step()) {
      this.completed.emit();
    } else {
      void this.router.navigate([this.copyReturnPath()], {
        fragment: this.sharedMovementId(),
        replaceUrl: true,
      });
    }
  }

  private focusHeading(): void {
    const heading = this.heading()?.nativeElement;

    if (heading) {
      heading.focus();
    } else {
      this.purchaseView()?.focusHeading();
      this.ledgerView()?.focusHeading();
    }
  }

  private readonly readPasskeyAvailability = effect((onCleanup) => {
    if (!this.workspace.canInitialize()) {
      return;
    }

    const check = new AbortController();

    onCleanup(() => check.abort());
    void this.workspace.hasAccountPasskey(check.signal).then((available) => {
      if (!check.signal.aborted) {
        this.hasPasskey.set(available);
      }
    });
  });

  private readonly startCopy = afterRenderEffect({
    write: () => {
      const ledger = this.store.ledger();
      const target = this.workspace.target();

      // Keep the selected Household while the copy form opens the Personal vault.
      const copying = this.step() === 'household-bring' || this.sharedMovementId();

      if (!this.copyTarget() && !this.workspace.busy() && ledger && target && copying) {
        this.copyTarget.set({
          target,
          destination: householdCopyDestination(ledger, this.store.blocksEnabled()),
          merchants: merchantWritesEnabled
            ? ledger.merchants?.filter(({ archived }) => !archived).map(({ id, name }) => ({ id, name }))
            : undefined,
        });
      }
    },
  });

  private readonly focusAfterUnlock = afterRenderEffect({
    write: () => {
      const ready = this.workspace.vaultReady();
      const profile = (this.householdName() ?? this.profileName())?.nativeElement;

      if (ready && this.document.activeElement === this.document.body) {
        if (profile) {
          profile.focus();
        } else {
          this.focusHeading();
        }
      }
    },
  });
}
