import { LoadingStatus } from '@nive/web-angular/ui/feedback/loading-status';
import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import {
  afterNextRender,
  ChangeDetectorRef,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
  type ElementRef,
} from '@angular/core';
import { NavigationCancel, NavigationEnd, NavigationError, NavigationStart, Router, RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { localVaultOwner, Session } from '@nive/web-angular/auth/session/session';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import { Button, Field, Heading, LinkButton, PinInput, Textarea } from '@nive/web-angular/ui';
import { checkRecoveryWords } from '@visomi-stack/web-frontend-db';

import { vaultAddress, type VaultTarget } from '../../db/vault-contracts';
import { withVaultPin } from '../../db/vault-enrollment';
import { canTryPrf, UnlockCapabilities } from '../../shared/vault/unlock-capabilities';
import { watchVaultActivity } from '../../shared/vault/vault-auto-lock';
import { vaultMessage, vaultErrorCode } from '../../shared/vault/vault-messages';
import { pinRecoveryCompletion, savePinResetReturn } from '../vault-navigation';

import { VaultPinResetAccess } from './pin-reset-access';
import {
  pinResetExpired,
  pinResetFailure,
  pinResetNeedsVerification,
  pinResetVerificationFailure,
} from './pin-reset-messages';

type Preflight = Awaited<ReturnType<VaultPinResetAccess['check']>>;
type Ready = Extract<Preflight, { status: 'ready' }>;
type DraftConsent = Extract<Preflight, { status: 'blocked' }>['draftConsent'];
type Step =
  | 'authentication'
  | 'authentication-error'
  | 'verify'
  | 'words'
  | 'checking'
  | 'link'
  | 'device-limit'
  | 'draft'
  | 'pin'
  | 'changing'
  | 'opening'
  | 'current'
  | 'changed'
  | 'leaving';

@Component({
  selector: 'app-vault-pin-reset',
  imports: [
    LoadingStatus,
    Button,
    Field,
    Heading,
    LinkButton,
    NavigationHeading,
    NgTemplateOutlet,
    PinInput,
    RouterLink,
    Textarea,
  ],
  providers: [VaultPinResetAccess],
  templateUrl: './pin-reset.html',
  host: {
    '(window:pagehide)': 'hideForm()',
    '(window:pageshow)': 'showForm()',
  },
})
export class VaultPinReset {
  private readonly document = inject(DOCUMENT);
  private readonly changeDetector = inject(ChangeDetectorRef);
  private readonly destroyRef = inject(DestroyRef);
  private readonly router = inject(Router);
  private readonly session = inject(Session);
  private readonly access = inject(VaultPinResetAccess);
  private readonly links = inject(SurfaceLinks);
  private readonly capabilities = inject(UnlockCapabilities);

  private readonly hasPasskey = signal(false);
  private readonly completion = signal<{ ownerId: string; passkeyRemoved: boolean } | undefined>(undefined);
  private readonly controller = signal(new AbortController());
  private readonly suspended = signal(false);
  private readonly interactive = signal(false);

  private readonly ownerId = computed(() => localVaultOwner(this.session, false));

  private readonly wordControl = viewChild<ElementRef<HTMLTextAreaElement>>('words');

  private deadline?: number;
  private activity?: ReturnType<typeof watchVaultActivity>;
  private words = '';
  private consent?: DraftConsent;
  private ready?: Ready;
  private activePin?: Uint8Array;
  private account?: string;

  protected readonly step = signal<Step>('authentication');
  protected readonly notice = signal('');
  protected readonly pin = signal('');
  protected readonly confirmation = signal('');
  protected readonly pinError = signal('');
  protected readonly reviewDetailsAtRisk = signal(false);

  protected readonly mayCancel = computed(() => !['changed', 'changing', 'opening'].includes(this.step()));
  protected readonly showPasskey = computed(() => canTryPrf(this.capabilities.prf()) && this.hasPasskey());
  protected readonly visible = computed(
    () =>
      !this.suspended() &&
      this.step() !== 'leaving' &&
      Boolean(this.ownerId()) &&
      (this.step() !== 'changed' || this.ownerId() === this.completion()?.ownerId),
  );

  readonly target = input.required<VaultTarget>();
  readonly destination = input.required<'/vault' | '/household' | '/personal' | '/home'>();
  protected readonly pairingParams = computed(() => ({
    ...vaultAddress(this.target()),
    sample: 'vault-backup',
    ...(this.destination() === '/household' && { kind: 'family' }),
  }));
  protected readonly reauthenticate = computed(() => {
    const url = this.router.createUrlTree(['/vault/pairing'], {
      queryParams: {
        ...this.pairingParams(),
        ...(this.destination() === '/personal' && { from: 'personal' }),
        ...(this.destination() === '/home' && { from: 'home' }),
        reset: 'pin',
      },
    });

    return this.links.reauthenticate(this.router.serializeUrl(url));
  });

  readonly workspaceReturn = input<string | undefined>();

  protected rememberWorkspaceReturn(): void {
    const path = this.workspaceReturn();

    if (path) {
      // Account verification opens a new document and cannot carry private fragments in its return query.
      savePinResetReturn(this.document.defaultView, this.target(), path);
    }
  }

  protected submitWords(event: Event, value: string): void {
    event.preventDefault();

    if (!this.interactive() || this.step() !== 'words') {
      return;
    }

    this.notice.set('');
    const checked = checkRecoveryWords(value);

    if (checked.kind === 'count') {
      this.notice.set($localize`:@@vaultRecoveryWordsCount:Enter all 12 recovery words.`);

      return;
    }

    if (checked.kind === 'word') {
      this.notice.set(
        $localize`:@@vaultRecoveryWordUnknown:Word ${checked.position}:position: isn’t on the recovery word list.`,
      );

      return;
    }

    this.words = checked.normalized;
    this.clearWordControl();
    this.deadline = this.document.defaultView?.setTimeout(() => this.expire(), 300_000);
    void this.checkWords();
  }

  protected async checkWords(consent?: DraftConsent): Promise<void> {
    const abortSignal = this.controller().signal;

    this.step.set('checking');

    try {
      const result = await this.access.check(this.target(), this.words, abortSignal, consent);

      if (abortSignal.aborted) {
        if (result.status === 'ready') {
          result.cancel();
        }

        return;
      }

      if (result.status === 'blocked') {
        this.showDraft(result.draftConsent);

        return;
      }

      this.ready = result;
      this.reviewDetailsAtRisk.set(result.reviewDetailsAtRisk === true);
      this.step.set('pin');
    } catch (error) {
      this.failure(error, abortSignal);
    }
  }

  protected acceptDraft(): void {
    if (this.step() === 'draft' && this.consent) {
      void this.checkWords(this.consent);
    }
  }

  protected async submitPin(event: Event): Promise<void> {
    event.preventDefault();
    const ready = this.ready;
    const ownerId = this.ownerId();

    if (this.step() !== 'pin' || !ready || !ownerId) {
      return;
    }

    const abortSignal = this.controller().signal;

    this.pinError.set('');

    try {
      await withVaultPin(this.pin(), this.confirmation(), async (bytes) => {
        this.clearPinInputs();
        this.step.set('changing');
        this.activePin = Uint8Array.from(bytes);

        const result = await ready.commit(bytes);

        abortSignal.throwIfAborted();

        if (result.status === 'blocked') {
          this.clearActivePin();
          this.showDraft(result.draftConsent);

          return;
        }

        this.words = '';
        this.releasePreflight();

        if (result.status === 'current-pin') {
          this.step.set('current');

          return;
        }

        if (ownerId === this.ownerId()) {
          this.completion.set({ ownerId, passkeyRemoved: result.passkeyRemoved });
        }
      });

      if (!abortSignal.aborted && this.completion()) {
        await this.openVault('pin-argon2id');
      }
    } catch (error) {
      if (this.step() === 'pin' && vaultErrorCode(error) === 'pin-invalid') {
        this.pinError.set(vaultMessage('pin-invalid'));
      } else {
        this.failure(error, abortSignal);
      }
    }
  }

  protected async openVault(method: 'pin-argon2id' | 'passkey-prf'): Promise<void> {
    const abortSignal = this.controller().signal;
    const pin = this.activePin;
    const previous = this.step();

    this.clearWordControl();
    this.step.set('opening');

    try {
      await this.access.open(this.target(), method, abortSignal, pin);

      abortSignal.throwIfAborted();
      this.clearActivePin();

      await this.goBack();
    } catch (error) {
      if (!abortSignal.aborted) {
        if (this.completion()) {
          this.reset('changed');
        } else if (method === 'passkey-prf') {
          this.reset(previous);
          this.notice.set(
            $localize`:@@vaultPinResetPasskeyRetry:We couldn’t open this vault with your passkey. Try again.`,
          );
        } else {
          this.failure(error, abortSignal);
        }
      }
    }
  }

  protected async goBack(): Promise<void> {
    const completion = this.completion();
    const changed = completion !== undefined && completion.ownerId === this.ownerId();

    this.reset('leaving');

    const options = {
      replaceUrl: changed,
      ...(changed && {
        info: {
          [pinRecoveryCompletion]: { pairingParams: this.pairingParams(), passkeyRemoved: completion.passkeyRemoved },
        },
      }),
    };
    const returnTo = this.workspaceReturn();
    const navigation = returnTo
      ? this.router.navigateByUrl(returnTo, options)
      : this.router.navigate([this.destination()], { ...options, queryParams: vaultAddress(this.target()) });
    const navigated = await navigation.catch(() => false);

    if (returnTo && navigated) {
      savePinResetReturn(this.document.defaultView, this.target(), null);
    }

    if (!navigated && this.step() === 'leaving' && !this.destroyRef.destroyed) {
      this.retry();
    }
  }

  protected retry(): void {
    this.reset(this.completion() ? 'changed' : 'authentication');
  }

  protected hideForm(): void {
    this.activity?.stop();
    this.suspended.set(true);
    this.interrupt();
    // Remove the native inputs before the browser can restore their values.
    this.changeDetector.detectChanges();
  }

  protected showForm(): void {
    this.suspended.set(false);
    this.watchActivity();
  }

  private watchActivity(): void {
    this.activity?.stop();
    this.activity = watchVaultActivity(this.document, () => {
      if (this.activity?.expired()) {
        this.expire();
      }
    });
  }

  private showDraft(consent: DraftConsent): void {
    this.releasePreflight();
    this.consent = consent;
    this.step.set('draft');
  }

  private expire(): void {
    if (['words', 'checking', 'draft', 'pin', 'changing', 'opening', 'current'].includes(this.step())) {
      this.retry();

      if (!this.completion()) {
        this.notice.set(pinResetExpired());
      }
    }

    this.watchActivity();
  }

  private failure(error: unknown, abortSignal: AbortSignal): void {
    if (abortSignal.aborted) {
      return;
    }

    if (error instanceof DOMException && error.name === 'TimeoutError') {
      this.expire();

      return;
    }

    const { kind, message } = pinResetFailure(error);

    this.reset(kind);
    this.notice.set(message);
  }

  private async verifyRecovery(abortSignal: AbortSignal): Promise<void> {
    try {
      await this.access.verify(abortSignal);

      if (!abortSignal.aborted) {
        this.step.set('words');
      }
    } catch (error) {
      if (!abortSignal.aborted) {
        const needsVerification = pinResetNeedsVerification(error);

        this.notice.set(needsVerification ? '' : pinResetVerificationFailure(error));
        this.step.set(needsVerification ? 'verify' : 'authentication-error');
      }
    }
  }

  private clearWordControl(): void {
    const control = this.wordControl()?.nativeElement;

    if (control) {
      control.value = '';
    }
  }

  private clearPinInputs(): void {
    this.pin.set('');
    this.confirmation.set('');
  }

  private clearActivePin(): void {
    this.activePin?.fill(0);
    this.activePin = undefined;
  }

  private releasePreflight(): void {
    this.ready?.cancel();
    this.ready = undefined;
    this.reviewDetailsAtRisk.set(false);
  }

  private interrupt(): void {
    if (this.step() !== 'leaving') {
      this.retry();
    }
  }

  private reset(step: Step): void {
    this.controller().abort();
    this.controller.set(new AbortController());
    this.document.defaultView?.clearTimeout(this.deadline);
    this.deadline = undefined;
    this.words = '';
    this.consent = undefined;
    this.clearWordControl();
    this.clearPinInputs();
    this.clearActivePin();
    this.releasePreflight();
    this.notice.set('');
    this.pinError.set('');
    this.step.set(step);
  }

  private readonly initialize = afterNextRender(() => {
    this.watchActivity();
    this.interactive.set(true);

    let leaving: number | undefined;

    this.router.events.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((event) => {
      if (event instanceof NavigationStart) {
        leaving = event.id;
        this.reset('leaving');
      } else if (
        (event instanceof NavigationEnd || event instanceof NavigationCancel || event instanceof NavigationError) &&
        event.id === leaving
      ) {
        leaving = undefined;
        this.retry();
      }
    });

    this.destroyRef.onDestroy(() => {
      this.activity?.stop();
      this.reset('leaving');
    });
  });

  private readonly trackSession = effect((cleanup) => {
    const abortSignal = this.session.cancellation();
    const account = this.session.user()?.id;
    const owner = this.ownerId();
    const target = this.target();
    const interrupt = () => this.interrupt();
    let current = true;

    abortSignal.addEventListener('abort', interrupt, { once: true });
    cleanup(() => {
      current = false;
      abortSignal.removeEventListener('abort', interrupt);
    });

    untracked(() => {
      if (account !== this.account) {
        this.account = account;
        this.completion.set(undefined);
        this.interrupt();
      } else if (!owner) {
        this.interrupt();
      }

      this.hasPasskey.set(false);

      if (!owner || abortSignal.aborted || !this.document.defaultView) {
        return;
      }

      void this.access
        .hasPasskey(target)
        .then((passkey) => {
          if (current && !abortSignal.aborted && this.ownerId() === owner) {
            this.hasPasskey.set(passkey);
          }
        })
        .catch(() => undefined);
    });
  });

  private readonly checkAuthentication = effect(() => {
    if (!(this.interactive() && this.visible() && this.step() === 'authentication')) {
      return;
    }

    const abortSignal = this.controller().signal;

    void untracked(() => this.verifyRecovery(abortSignal));
  });
}
