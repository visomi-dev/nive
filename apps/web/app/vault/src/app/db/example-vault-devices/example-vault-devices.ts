import type { UrlTree } from '@angular/router';
import type { ElementRef } from '@angular/core';
import {
  ChangeDetectorRef,
  Component,
  afterNextRender,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import { Router, RouterLink } from '@angular/router';
import type { WrappingContext } from '@visomi-stack/shared-db';
import { Navigation } from '@nive/web-angular/shared/navigation';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Session } from '@nive/web-angular/auth/session/session';
import { CopyCode } from '@nive/web-angular/shared/copy-code/copy-code';
import {
  LoadingSkeleton,
  Alert,
  Badge,
  Button,
  Card,
  Disclosure,
  Field,
  Heading,
  Input,
  Label,
  Link,
  LinkButton,
  PinInput,
  Text,
  Textarea,
} from '@nive/web-angular/ui';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';

import { VaultSession } from '../../shared/vault/vault-session';
import { PairingRequestDetails } from '../../shared/vault/pairing-request-details/pairing-request-details';
import { VaultPinHelpLink } from '../../shared/vault/vault-pin-help-link/vault-pin-help-link';
import { vaultErrorCode, vaultMessage, vaultPrimaryMessage } from '../../shared/vault/vault-messages';
import {
  personalLedgerObjectId,
  vaultAddress,
  vaultLocalKey,
  vaultPrivatePath,
  type VaultTarget,
} from '../vault-contracts';
import { withVaultPin } from '../vault-enrollment';
import { ExampleVaultPairing } from '../example-vault-pairing';
import { ExampleVaultPairingNotices } from '../example-vault-pairing-notices';
import { CreatePasskeyLink } from '../../shared/passkey/create-passkey-link';

@Component({
  selector: 'app-example-vault-devices',
  host: {
    class: 'grid min-w-0 gap-4',
    '(window:pagehide)': 'suspendRecoveryForm()',
    '(window:pageshow)': 'recoveryFormSuspended.set(false)',
  },
  imports: [
    CreatePasskeyLink,
    LoadingSkeleton,
    Alert,
    Badge,
    Button,
    Card,
    CopyCode,
    Disclosure,
    Field,
    Heading,
    Input,
    Label,
    Link,
    LinkButton,
    NavigationHeading,
    PinInput,
    PairingRequestDetails,
    Text,
    Textarea,
    RouterLink,
    NgTemplateOutlet,
    VaultPinHelpLink,
  ],
  providers: [ExampleVaultPairing],
  templateUrl: './example-vault-devices.html',
})
export class ExampleVaultDevices {
  private readonly route = inject(Router);
  private readonly notices = inject(ExampleVaultPairingNotices, { optional: true });
  private readonly document = inject(DOCUMENT);
  private readonly changeDetector = inject(ChangeDetectorRef);
  private readonly session = inject(Session);
  private readonly navigation = inject(Navigation);
  private readonly vault = inject(VaultSession);

  private readonly reviewPin = viewChild<PinInput>('reviewPin');

  private readonly methodsRendered = signal(false);
  private readonly methodBinding = signal<WrappingContext | undefined>(undefined);

  private readonly recoveryFile = viewChild<ElementRef<HTMLInputElement>>('file');
  private readonly recoveryWords = viewChild<ElementRef<HTMLTextAreaElement>>('words');
  private readonly reviewOutcome = viewChild<ElementRef<HTMLElement>>('reviewOutcome');
  private readonly passkeyContinuation = viewChild<ElementRef<HTMLButtonElement>>('passkeyContinuation');

  private methodLoad?: AbortSignal;

  protected readonly links = inject(SurfaceLinks);
  protected readonly pairing = inject(ExampleVaultPairing);

  protected readonly recoveryFormSuspended = signal(false);
  protected readonly alternate = signal<WrappingContext | undefined>(undefined);
  protected readonly methodBusy = signal(false);
  protected readonly methodNotice = signal('');
  protected readonly needsFirstPasskey = signal(false);
  protected readonly newPin = signal('');
  protected readonly confirmPin = signal('');
  protected readonly pinConsent = signal(false);
  protected readonly reviewCode = signal('');
  protected readonly approving = signal(false);

  protected readonly recoveredVault = computed(
    () =>
      this.pairing.recoveryResults().some(({ status }) => status === 'recovered') ||
      Boolean(this.pairing.recoveredFileIdentity()),
  );
  protected readonly recoveryText = computed(() => {
    const material = this.pairing.recoveryInput();

    return typeof material === 'string' ? material : '';
  });
  protected readonly primaryMethod = computed(() => this.methodBinding()?.method);
  protected readonly usableMethods = computed(() => {
    const binding = this.methodBinding();

    return Boolean(binding && this.vault.canResume(binding));
  });
  protected readonly pairingPrimaryPrompt = computed(() => {
    const binding = this.pairing.existing();

    return binding && this.vault.canResume(binding) && !this.vault.openedWithPrimary(binding)
      ? vaultPrimaryMessage(binding.method)
      : '';
  });
  protected readonly pairCommand = computed(() => {
    const request = this.pairing.pending();

    return request ? `nive pair --request ${request.proof.requestId}` : '';
  });
  protected readonly workspacePath = computed(() =>
    this.pairing.vaultUse() === 'household' ? '/household' : '/vault',
  );

  readonly target = input.required<VaultTarget>();

  protected readonly hasPendingReview = computed(() => {
    const { tenantId, scopeId } = this.target();

    return (
      this.notices?.pending().some((request) => request.tenantId === tenantId && request.scopeId === scopeId) ?? false
    );
  });
  protected readonly spokenCode = computed(() => {
    const digits = this.pairing.code().replaceAll(' ', '').split('').join(' ');

    return $localize`:@@vaultPairingSpokenCode:Pairing code, ${digits}:digits:`;
  });

  protected readonly pairCommandLabel = $localize`:@@agentCopyPair:Copy browser pairing command`;
  protected readonly codeLabel = $localize`:@@vaultPairingCodeLabel:Pairing code`;
  protected readonly fingerprintLabel = $localize`:@@vaultDevicesRecipientFingerprint:New device fingerprint`;

  protected manualProof = '';

  readonly runtimePairing = input(false);
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly assistantReview = input(false, { alias: 'assistant-review' });
  readonly linked = output<void>();
  readonly backed = input(false);
  readonly review = input<string>();
  readonly rpId = input.required<string>();
  readonly recover = input(false);
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly returnLink = input<UrlTree>(undefined, { alias: 'return-link' });

  readonly recovering = computed(() => Boolean(this.pairing.recoveryMode() ?? this.pairing.recoveryReauth()));

  protected recoveryReturn(target: VaultTarget): UrlTree | undefined {
    return vaultPrivatePath(target) === vaultPrivatePath(this.target()) ? this.returnLink() : undefined;
  }

  protected opensPersonalVault(destination: string | UrlTree): boolean {
    const url = typeof destination === 'string' ? destination : this.route.serializeUrl(destination);

    return url.split(/[?#]/, 1)[0] === '/vault';
  }

  protected workspaceParams(target: VaultTarget) {
    const { tenantId, scopeId } = target;

    return this.recoveryPath(target) === '/household' ? { tenantId, scopeId } : vaultAddress(target);
  }

  protected recoveryPath(target: VaultTarget): string {
    if (vaultPrivatePath(target) === vaultPrivatePath(this.target())) {
      return this.workspacePath();
    }

    return target.objectId === personalLedgerObjectId ? '/vault' : '/household';
  }

  protected recoveryReauthentication(target: VaultTarget): string {
    const queryParams = {
      ...vaultAddress(target),
      sample: 'vault-backup',
      ...(this.recoveryPath(target) === '/household' && { kind: 'family' }),
    };
    const pairing = this.route.createUrlTree(['/vault/pairing'], { queryParams });

    return this.links.reauthenticate(this.route.serializeUrl(pairing));
  }

  protected readonly returnTo = () => this.route.url;

  protected approveManually(event: Event, credential: HTMLInputElement): Promise<void> {
    event.preventDefault();

    if (this.approving()) {
      return Promise.resolve();
    }

    this.approving.set(true);

    return this.pairing.approve(this.manualProof, credential.value).finally(() => this.approving.set(false));
  }

  protected approveCode(event: Event): Promise<void> {
    event.preventDefault();
    const code = this.reviewCode();

    this.reviewCode.set('');

    if (this.approving()) {
      return Promise.resolve();
    }

    this.approving.set(true);

    return this.pairing.approveReview(code).finally(() => this.approving.set(false));
  }

  protected async copyReviewLink(link: string): Promise<void> {
    try {
      await this.document.defaultView!.navigator.clipboard.writeText(link);

      this.pairing.message.set($localize`:@@vaultPairingLinkCopied:Review link copied.`);
    } catch {
      this.pairing.message.set($localize`:@@vaultPairingLinkCopyFailed:Select and copy the review link below.`);
    }
  }

  protected async enrollAlternate(event?: Event): Promise<void> {
    event?.preventDefault();
    const binding = this.methodBinding();
    const load = this.methodLoad;
    const use = this.pairing.vaultUse();

    if (!binding || !load || !use || !this.canEnrollAlternate(load)) {
      return;
    }

    const pin = this.newPin();
    const confirmation = this.confirmPin();
    const usePin = binding.method === 'passkey-prf';

    if (usePin && !this.pinConsent()) {
      return;
    }

    this.clearPinEnrollment();
    this.methodNotice.set('');
    this.methodBusy.set(true);
    const cancellation = AbortSignal.any([load, this.vault.cancellation(), this.session.cancellation()]);

    try {
      const enroll = (value?: Uint8Array) => this.vault.enrollAlternate(binding, this.rpId(), use, cancellation, value);

      await (usePin ? withVaultPin(pin, confirmation, enroll) : enroll());

      const alternate = await this.vault.localAlternate(binding);

      if (!cancellation.aborted && alternate) {
        this.alternate.set(alternate);
        this.methodNotice.set(
          $localize`:@@vaultAlternateAdded:You can now open your vault with this method in this browser.`,
        );
      }
    } catch (error) {
      if (!cancellation.aborted) {
        const code = vaultErrorCode(error);

        this.needsFirstPasskey.set(code === 'passkey-required');
        this.methodNotice.set(this.enrollmentNotice(code, binding.method));
      }
    } finally {
      if (!load.aborted) {
        this.methodBusy.set(false);
      }
    }
  }

  protected suspendRecoveryForm(): void {
    if (!this.pairing.recoveryMode()) {
      return;
    }

    this.pairing.clearRecoveryInputs();
    // Remove the native controls before the browser can cache the page or restore their values.
    this.recoveryFormSuspended.set(true);
    this.changeDetector.detectChanges();
  }

  private canEnrollAlternate(load: AbortSignal): boolean {
    return !load.aborted && !this.methodBusy() && !this.alternate() && this.usableMethods();
  }

  private enrollmentNotice(code: string, method: WrappingContext['method']): string {
    if (code === 'cancelled') {
      return $localize`:@@vaultAlternateCancelled:You canceled setup.`;
    }

    return code === 'primary-required' ? vaultPrimaryMessage(method) : vaultMessage(code);
  }

  private clearPinEnrollment(): void {
    this.newPin.set('');
    this.confirmPin.set('');
    this.pinConsent.set(false);
  }

  private async readMethods(target: VaultTarget, cancellation: AbortSignal): Promise<void> {
    try {
      const binding = await this.vault.localLatestBinding(vaultLocalKey(target));
      const alternate = await (binding && this.vault.localAlternate(binding));

      if (!cancellation.aborted) {
        this.methodBinding.set(binding);
        this.alternate.set(alternate);
      }
    } catch (error) {
      if (!cancellation.aborted) {
        this.methodNotice.set(vaultMessage(vaultErrorCode(error)));
      }
    }
  }

  private readonly notifyLinked = effect(() => {
    if (this.runtimePairing() && this.pairing.paired()) {
      untracked(() => this.linked.emit());
    }
  });

  private readonly initializeMethods = afterNextRender(() => this.methodsRendered.set(true));

  private readonly loadMethods = effect((cleanup) => {
    const target = this.target();
    const navigation = this.navigation.context().cancellation;

    this.session.operationVersion();
    this.methodBinding.set(undefined);
    this.alternate.set(undefined);
    this.needsFirstPasskey.set(false);
    this.clearPinEnrollment();
    this.methodNotice.set('');
    this.methodBusy.set(false);

    const enrolled = this.pairing.existing() !== null || this.pairing.paired();

    if (!this.methodsRendered() || !this.backed() || !this.session.full() || !enrolled) {
      return;
    }

    const controller = new AbortController();
    const cancellation = AbortSignal.any([controller.signal, navigation, this.session.cancellation()]);

    this.methodLoad = cancellation;
    cleanup(() => controller.abort());
    void this.readMethods(target, cancellation);
  });

  private readonly clearPinOnLock = effect(() => {
    if (!this.usableMethods()) {
      this.clearPinEnrollment();
    }
  });

  private readonly clearRecoveryFile = afterRenderEffect({
    write: () => {
      const file = this.recoveryFile()?.nativeElement;

      const material = this.pairing.recoveryInput();

      if (file && (!material || typeof material === 'string')) {
        file.value = '';
      }
    },
  });

  private readonly initialize = afterNextRender(() => {
    const navigation = this.navigation.context().cancellation;

    void this.pairing.initialize(this.target(), this.rpId(), this.backed()).then(() => {
      if (this.recover() && !navigation.aborted) {
        this.pairing.selectRecovery('words');
      }
    });
  });

  private readonly loadReview = effect((cleanup) => {
    const requestId = this.review();

    if (!this.backed() || !this.pairing.ready()) {
      return;
    }

    const controller = new AbortController();
    const ready = this.pairing.approverReady();

    this.reviewCode.set('');
    void this.pairing.loadReview(ready ? requestId : undefined, controller.signal);
    cleanup(() => controller.abort());
  });

  private readonly focusPasskeyContinuation = afterRenderEffect({
    write: () => {
      const continuation = this.passkeyContinuation();

      if (continuation && this.document.activeElement === this.document.body) {
        continuation.nativeElement.focus();
      }
    },
  });

  private readonly focusReviewOutcome = afterRenderEffect({
    write: () => {
      const outcome = this.reviewOutcome();

      if (outcome && this.document.activeElement === this.document.body) {
        outcome.nativeElement.focus();
      }
    },
  });

  private readonly focusReviewCode = afterRenderEffect({
    write: () => this.reviewPin()?.focus(),
  });

  private readonly focusRecoveryWords = afterRenderEffect({
    write: () => this.recoveryWords()?.nativeElement.focus(),
  });
}
