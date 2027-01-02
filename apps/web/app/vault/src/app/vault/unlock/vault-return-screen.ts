import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  type ElementRef,
  afterNextRender,
  afterRenderEffect,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { Action } from '@nive/web-angular/auth/shared/action';
import { isWorkspacePath, personalPath } from '@nive/web-angular/auth/session/workspace-return';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { BrandMark } from '@nive/web-angular/shared/brand-mark/brand-mark';
import { Navigation } from '@nive/web-angular/shared/navigation';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Field, Heading, Link, LinkButton, Loader, PinInput, Text } from '@nive/web-angular/ui';

import type { VaultWorkspace } from '../../db/vault-workspace';
import { VaultSession } from '../../shared/vault/vault-session';

export function needsVaultReturn(workspace: VaultWorkspace): boolean {
  return (
    workspace.bindingLoaded() &&
    workspace.enrolled() &&
    !workspace.vaultReady() &&
    (!workspace.household || !workspace.awaitingHouseholdVerification())
  );
}

@Component({
  selector: 'app-vault-return-screen',
  imports: [
    AuthFeedback,
    BrandMark,
    Button,
    Field,
    Heading,
    Link,
    LinkButton,
    Loader,
    NavigationHeading,
    PinInput,
    Text,
    RouterLink,
  ],
  templateUrl: './vault-return-screen.html',
})
export class VaultReturnScreen {
  private readonly destroyRef = inject(DestroyRef);
  private readonly document = inject(DOCUMENT);
  private readonly navigation = inject(Navigation);
  private readonly router = inject(Router);
  private readonly vault = inject(VaultSession);

  private readonly pin = viewChild(PinInput);

  private readonly visible = signal(false);
  private readonly attempted = signal(false);
  private readonly focusUnlockRequested = signal(false);

  /** Lock version when the view opened. This screen may only appear after an explicit lock. */
  readonly entryLockVersion = input(this.vault.explicitLockVersion());

  private readonly lockVersion = linkedSignal(() => this.entryLockVersion());

  private readonly returnAddress = computed(
    () => this.router.lastSuccessfulNavigation()?.finalUrl?.toString() ?? this.router.url,
  );

  private readonly unlockButton = viewChild<ElementRef<HTMLButtonElement>>('unlockButton');

  private wasLocked = false;
  private automatic?: { controller: AbortController; done: Promise<void> };
  private manual?: AbortController;

  protected readonly action = inject(Action);

  protected readonly manualPending = signal(false);
  protected readonly pinPending = signal(false);
  protected readonly pinSelected = signal(false);
  protected readonly helpAvailable = signal(false);
  protected readonly helpOpen = signal(false);
  protected readonly announceWaiting = signal(false);

  readonly workspace = input.required<VaultWorkspace>();
  readonly waiting = input(false);
  protected readonly locked = computed(() => !this.waiting() && needsVaultReturn(this.workspace()));
  protected readonly pinMode = computed(() => {
    const workspace = this.workspace();

    return workspace.showPin() && (this.pinSelected() || workspace.missingPasskey() || !workspace.showPrf());
  });
  protected readonly recovery = computed(() => {
    const workspace = this.workspace();

    return (
      this.router.lastSuccessfulNavigation()?.extras.info === 'passkey-recovery' ||
      !workspace.hasBinding() ||
      (workspace.missingPasskey() && !workspace.showPin())
    );
  });
  protected readonly pairingFrom = computed(() =>
    personalPath.test(this.returnAddress().split(/[?#]/, 1)[0]) ? 'personal' : 'home',
  );
  protected readonly pairingState = computed(() =>
    isWorkspacePath(this.returnAddress().split(/[?#]/, 1)[0]) ? { workspaceReturn: this.returnAddress() } : undefined,
  );
  protected readonly sourceParams = computed(() => (this.workspace().household ? {} : { from: this.pairingFrom() }));
  protected readonly wordsParams = computed(() => {
    const workspace = this.workspace();
    const target = workspace.pairingParams();

    return workspace.hasBinding() ? { ...target, reset: 'pin', ...this.sourceParams() } : target;
  });

  protected readonly helpLabel = $localize`:@@vaultReturnNeedHelp:Can't get in?`;

  readonly unlocked = output<void>();
  readonly signOut = output<void>();

  protected async unlockPasskey(): Promise<void> {
    if (this.manualPending()) {
      return;
    }

    this.attempted.set(true);
    this.manualPending.set(true);
    const controller = new AbortController();
    const request = AbortSignal.any([controller.signal, this.navigation.context().cancellation]);

    this.manual = controller;

    try {
      if (this.automatic) {
        this.automatic.controller.abort();

        await this.automatic.done;
      }

      if (request.aborted || !this.visible() || !this.locked()) {
        return;
      }

      await this.workspace().unlock(false, false, request);

      if (!request.aborted && this.visible() && this.locked()) {
        this.helpAvailable.set(true);

        if (this.document.activeElement === this.document.body) {
          this.focusUnlockRequested.set(true);
        }
      }
    } finally {
      this.manual = undefined;
      this.manualPending.set(false);
    }
  }

  protected selectPin(): void {
    this.automatic?.controller.abort();
    this.attempted.set(true);
    this.pinSelected.set(true);
  }

  protected backToUnlock(): void {
    this.helpOpen.set(false);
    this.focusUnlockRequested.set(true);
  }

  protected async unlockPin(): Promise<void> {
    if (this.pinPending() || this.workspace().pinUnlockBusy() || !this.workspace().canUnlockPin()) {
      return;
    }

    this.pinPending.set(true);

    try {
      await this.workspace().unlockWithPin(false, true);
    } finally {
      this.pinPending.set(false);
    }
  }

  private startAutomatic(workspace: VaultWorkspace, navigation: AbortSignal, waitingPin: boolean | undefined): void {
    this.attempted.set(true);
    const controller = new AbortController();
    const request = AbortSignal.any([controller.signal, navigation]);
    const done = untracked(() =>
      waitingPin
        ? workspace.unlockWaitingPin(request).then(() => {
            if (!request.aborted && !workspace.vaultReady()) {
              this.pinSelected.set(true);
            }
          })
        : workspace.unlock(false, true, request),
    );

    this.automatic = { controller, done };

    void done.finally(() => {
      if (this.automatic?.controller === controller) {
        this.automatic = undefined;
      }
    });
  }

  private updateVisibility(visible: boolean): void {
    if (visible && !this.visible()) {
      this.lockVersion.set(this.vault.explicitLockVersion());
      this.attempted.set(false);
      this.pinSelected.set(false);
      this.focusUnlockRequested.set(this.helpOpen());
      this.helpOpen.set(false);
      this.helpAvailable.set(false);
    } else if (!visible) {
      this.automatic?.controller.abort();
      this.manual?.abort();
    }

    this.visible.set(visible);
  }

  private canStartAutomatic(workspace: VaultWorkspace): boolean {
    return (
      this.locked() &&
      !this.recovery() &&
      !this.manualPending() &&
      !workspace.busy() &&
      this.lockVersion() === this.vault.explicitLockVersion()
    );
  }

  private readonly watchVisibility = afterNextRender(() => {
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const update = () => this.updateVisibility(this.document.visibilityState === 'visible');
    const view = this.document.defaultView;

    // The first visibility read belongs to this entry, including explicit locks during loading.
    this.visible.set(this.document.visibilityState === 'visible');
    this.document.addEventListener('visibilitychange', update, options);
    view?.addEventListener('pagehide', () => this.updateVisibility(false), options);
    view?.addEventListener('pageshow', update, options);
    this.destroyRef.onDestroy(() => {
      listeners.abort();
      this.automatic?.controller.abort();
      this.manual?.abort();
    });
  });

  private readonly announceDiscovery = afterRenderEffect((cleanup) => {
    const view = this.document.defaultView;

    if (!view || !this.waiting()) {
      this.announceWaiting.set(false);

      return;
    }

    const timer = view.setTimeout(() => this.announceWaiting.set(true), 400);

    cleanup(() => view.clearTimeout(timer));
  });

  private readonly tryChainedUnlock = afterRenderEffect(() => {
    const workspace = this.workspace();
    const navigation = this.navigation.context().cancellation;

    if (!this.visible() || this.navigation.active() || navigation.aborted) {
      return;
    }

    if (workspace.vaultReady()) {
      this.pinSelected.set(false);
      this.attempted.set(true);

      return;
    }

    if (!this.canStartAutomatic(workspace)) {
      return;
    }

    const waitingPin = workspace.canUseWaitingPin?.();

    const passkey =
      !this.attempted() && !this.pinMode() && workspace.canUnlockPasskey() && !workspace.skipAutomaticPasskey?.();

    if (!waitingPin && !passkey) {
      return;
    }

    this.startAutomatic(workspace, navigation, waitingPin);
  });

  private readonly reportUnlock = afterRenderEffect({
    write: () => {
      if (this.locked()) {
        this.wasLocked = true;

        return;
      }

      if (!(this.wasLocked && this.workspace().vaultReady())) {
        return;
      }

      this.wasLocked = false;
      this.focusUnlockRequested.set(false);
      this.helpOpen.set(false);
      this.helpAvailable.set(false);
      this.unlocked.emit();
    },
  });

  private readonly focusPin = afterRenderEffect({
    write: () => {
      if (
        this.pin() &&
        !this.workspace().busy() &&
        this.workspace().canUnlockPin() &&
        (this.pinSelected() || this.workspace().pinUnlockError() || this.workspace().unlockPaused()) &&
        this.document.activeElement === this.document.body
      ) {
        this.pin()?.focus();
      }
    },
  });

  private readonly focusUnlock = afterRenderEffect({
    write: () => {
      const button = this.unlockButton()?.nativeElement;

      if (!(this.focusUnlockRequested() && button && !button.disabled)) {
        return;
      }

      this.focusUnlockRequested.set(false);
      button.focus();
    },
  });
}
