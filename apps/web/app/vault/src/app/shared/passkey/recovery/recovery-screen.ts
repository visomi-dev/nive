import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, DestroyRef, afterNextRender, computed, inject, signal, viewChild } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import type { Pending, SessionView } from '@nive/web-angular/auth/session/models';
import { Session, anonymousSession } from '@nive/web-angular/auth/session/session';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthShell } from '@nive/web-angular/auth/shared/auth-shell/auth-shell';
import { CodeEntry } from '@nive/web-angular/auth/shared/code-entry/code-entry';
import { EmailEntry } from '@nive/web-angular/auth/shared/email-entry/email-entry';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Link, Loader, Text } from '@nive/web-angular/ui';
import { delayedLoading } from '@nive/web-angular/ui/feedback/delayed-loading';

import type { ReplacementVault } from '../../../vault/passkeys/replacement-local';
import { CombinedPasskey } from '../combined-passkey';
import { createCombinedCredential, getCombinedCredential } from '../combined-webauthn';
import { rememberPasskey } from '../passkey-entry-policy';
import { vaultStorageKey } from '../../storage/local-data';

import { PasskeyRecovery, type RecoveryFactor, type RecoveryOperation } from './passkey-recovery';

type Options<T> = { challengeId: string; options: T };
type Assertion = NonNullable<RecoveryOperation['assertion']>;
type EmailChallenge = Pending & { resendAt: number; attempts: number };
type Step = 'open' | 'email' | 'code' | 'factor' | 'resume' | 'check' | 'create' | 'confirm';

const savedChallenge = vaultStorageKey('nive:passkey-recovery-email');
const unavailable = $localize`:@@recoverPasskeyUnavailable:Use another browser that supports passkeys.`;
const offline = $localize`:@@recoverPasskeyOffline:Check your connection and try again.`;
const expired = $localize`:@@recoverPasskeyExpired:This request expired. Ask for a new code.`;
const failedCode = $localize`:@@recoverPasskeyCodeFailed:Check your email code or add your authenticator code.`;
const exhausted = $localize`:@@recoverPasskeyExhausted:Too many attempts. Ask for a new code.`;

@Component({
  selector: 'app-recovery-screen',
  imports: [
    RouterLink,
    AuthShell,
    AuthFeedback,
    EmailEntry,
    CodeEntry,
    NavigationHeading,
    Button,
    Heading,
    Link,
    Loader,
    Text,
  ],
  providers: [Action, AuthHttp, CombinedPasskey, PasskeyRecovery],
  templateUrl: './recovery-screen.html',
})
export class RecoveryScreen {
  private readonly view = inject(DOCUMENT).defaultView;
  private readonly destroyRef = inject(DestroyRef);
  private readonly router = inject(Router);
  private readonly session = inject(Session);
  private readonly recovery = inject(PasskeyRecovery);
  private readonly passkeys = inject(CombinedPasskey);
  private readonly navigation = inject(AuthNavigation);

  private readonly emailEntry = viewChild(EmailEntry);
  private readonly codeEntry = viewChild(CodeEntry);

  private readonly now = signal(Date.now());
  private readonly pending = signal<EmailChallenge | null>(null);
  private readonly operation = signal<RecoveryOperation | null>(null);

  private readonly lifetime = new AbortController();

  private email = '';
  private emailCode = '';

  protected readonly action = inject(Action);

  protected readonly step = signal<Step>('open');
  protected readonly vaults = signal<ReplacementVault[]>([]);
  protected readonly backup = signal(false);
  protected readonly canAddFactor = signal(false);

  protected readonly missing = computed(() => this.vaults().some(({ words }) => !words));
  protected readonly resendIn = computed(() =>
    Math.max(0, Math.ceil(((this.pending()?.resendAt ?? 0) - this.now()) / 1000)),
  );
  protected readonly codeExpired = computed(() => Date.parse(this.pending()?.expiresAt ?? '') <= this.now());
  protected readonly codeClosed = computed(() => {
    const pending = this.pending();

    return !pending || pending.attempts >= 5 || this.codeExpired();
  });
  protected readonly operationExpired = computed(() => {
    const operation = this.operation();

    return operation !== null && Date.parse(operation.expiresAt) <= this.now();
  });
  protected readonly signIn = computed(() => this.navigation.combinedPasskeyRoute('sign-in'));
  protected readonly otherRecovery = computed(() => this.navigation.authEntryRoute('/auth/recovery'));

  protected readonly sendLabel = $localize`:@@combinedSendCode:Send an email code`;
  protected readonly loading = delayedLoading(computed(() => this.step() === 'open' && this.action.busy()));

  protected open(): void {
    this.run('open', async (view, abortSignal) => {
      const operation = await this.restore(view, abortSignal);

      if (operation) {
        this.step.set('resume');

        return;
      }

      await this.session.load(true);

      abortSignal.throwIfAborted();

      if (this.session.full()) {
        await this.finish();

        return;
      }

      const pending = this.readChallenge(view);

      this.pending.set(pending);
      this.step.set(pending ? 'code' : 'email');
    });
  }

  protected requestCode(email = this.email): void {
    if (!email) {
      this.changeEmail();

      return;
    }

    this.run('request', async (view, abortSignal) => {
      const { flowId, expiresAt } = await this.recovery.request(email, abortSignal);

      abortSignal.throwIfAborted();
      this.email = email;
      this.emailCode = '';
      this.codeEntry()?.fields().reset({ code: '' });
      this.canAddFactor.set(false);
      this.saveChallenge(view, { flowId, expiresAt, attempts: 0, resendAt: Date.now() + 60_000 });
      this.step.set('code');
    });
  }

  protected changeEmail(): void {
    if (this.view) {
      this.clearOperation(this.view);
    }

    this.action.reset();
    this.step.set('email');
  }

  protected verify(code: string): void {
    this.emailCode = code;
    this.prove();
  }

  protected verifyFactor(code: string): void {
    this.prove({ kind: this.backup() ? 'recovery_code' : 'totp', code });
  }

  protected useFactor(): void {
    this.action.reset();
    this.backup.set(false);
    this.step.set('factor');
  }

  protected editCode(): void {
    this.emailCode = '';
    this.canAddFactor.set(false);
    this.action.reset();
    this.step.set('code');
  }

  protected continueRecovery(): void {
    this.run('continue', (_view, abortSignal) => this.check(abortSignal));
  }

  protected prepare(): void {
    this.action.reset();
    this.step.set(this.operation()?.assertion ? 'confirm' : 'create');
  }

  protected create(): void {
    this.run('create', async (view, abortSignal) => {
      if (this.missing()) {
        return;
      }

      const operation = this.operation()!;
      const { operationId } = operation;
      const creation = await this.passkeys.replace<Options<PublicKeyCredentialCreationOptionsJSON>>(
        'registration/options',
        { operationId, pinScopes: [] },
        abortSignal,
      );
      const registration = await createCombinedCredential(
        view,
        creation.options,
        this.operationSignal(operation, abortSignal),
      );

      registration.evaluation.discard();
      abortSignal.throwIfAborted();

      try {
        const assertion = await this.passkeys.replace<Assertion>(
          'registration/verify',
          { operationId, challengeId: creation.challengeId, response: registration.response },
          abortSignal,
        );

        this.operation.set({ ...operation, assertion });
        this.step.set('confirm');
      } catch (error) {
        await this.reconcile(view, abortSignal, error);
      }
    });
  }

  protected confirm(): void {
    this.run('confirm', async (view, abortSignal) => {
      let operation = this.operation()!;

      if (!operation.assertion || Date.parse(operation.assertion.expiresAt) <= Date.now()) {
        const resumed = await this.restore(view, abortSignal);

        if (!resumed) {
          await this.openAfterRotation();

          return;
        }

        operation = resumed;
      }

      const assertion = operation.assertion;

      if (!assertion) {
        await this.check(abortSignal);

        return;
      }

      const credential = await getCombinedCredential(
        view,
        assertion.options,
        this.operationSignal(operation, abortSignal),
      );

      credential.evaluation.discard();
      abortSignal.throwIfAborted();

      try {
        await this.passkeys.replace<SessionView>(
          'commit',
          { operationId: operation.operationId, challengeId: assertion.challengeId, response: credential.response },
          abortSignal,
        );
      } catch (error) {
        await this.reconcile(view, abortSignal, error);

        return;
      }

      rememberPasskey(view);

      await this.finish();
    });
  }

  protected startAgain(): void {
    this.run('cancel', async (view, abortSignal) => {
      let operation = this.operation();

      if (this.operationExpired()) {
        const resumed = await this.restore(view, abortSignal);

        operation = resumed;
      }

      if (operation) {
        try {
          await this.passkeys.replace('cancel', { operationId: operation.operationId }, abortSignal);
        } catch (error) {
          await this.reconcile(view, abortSignal, error);

          return;
        }
      }

      this.session.invalidateToken();
      this.clearOperation(view);
      this.step.set('email');
    });
  }

  protected vaultName(kind: ReplacementVault['kind']): string {
    return kind === 'family'
      ? $localize`:@@replaceHousehold:Household vault`
      : $localize`:@@replacePersonal:Personal vault`;
  }

  private prove(factor?: RecoveryFactor): void {
    const pending = this.pending();

    if (!pending || this.codeClosed() || !this.emailCode) {
      return;
    }

    this.run('verify', async (view, abortSignal) => {
      let operation: RecoveryOperation;

      try {
        const proof = await this.recovery.verify(pending.flowId, this.emailCode, factor, abortSignal);

        operation = proof;
      } catch (error) {
        if (!(error instanceof HttpErrorResponse) || error.error?.error !== 'verification_failed') {
          await this.reconcile(view, abortSignal, error);

          return;
        }

        const attempts = pending.attempts + 1;

        this.saveChallenge(view, { ...pending, attempts });
        this.canAddFactor.set(attempts < 5);

        if (attempts >= 5) {
          this.editCode();
          this.action.setError(exhausted, true);
        } else if (factor) {
          this.action.setError($localize`:@@recoverPasskeyFactorFailed:Check both codes and try again.`, true);
        } else {
          this.action.setError(failedCode, true);
        }

        return;
      }

      this.clearFields();
      this.acceptOperation(operation);

      try {
        await this.check(abortSignal);
      } catch (error) {
        this.step.set('resume');

        throw error;
      } finally {
        this.forgetChallenge(view);
      }
    });
  }

  private async restore(view: Window, abortSignal: AbortSignal): Promise<RecoveryOperation | null> {
    const operation = await this.recovery.resume(view, abortSignal);

    if (!operation) {
      return null;
    }

    abortSignal.throwIfAborted();
    this.clearOperation(view);
    this.acceptOperation(operation);

    return operation;
  }

  private acceptOperation(operation: RecoveryOperation): void {
    this.acceptToken(operation);
    this.operation.set(operation);
    this.now.set(Date.now());
  }

  private acceptToken({ csrfToken }: RecoveryOperation): void {
    this.session.accept({ ...anonymousSession, csrfToken }, false);
  }

  private async check(abortSignal: AbortSignal): Promise<void> {
    const { operationId } = this.operation()!;
    const { vaults } = await this.passkeys.replace<{ vaults: ReplacementVault[] }>(
      'checklist',
      { operationId },
      abortSignal,
    );

    this.vaults.set(vaults);
    this.step.set('check');
  }

  private async reconcile(view: Window, abortSignal: AbortSignal, error: unknown): Promise<void> {
    abortSignal.throwIfAborted();

    if (error instanceof HttpErrorResponse && error.status === 0) {
      this.action.setError(offline, true);

      return;
    }

    const operation = await this.restore(view, abortSignal);

    if (operation) {
      this.step.set('resume');
    } else if (this.operation()) {
      await this.openAfterRotation();
    } else {
      throw error;
    }
  }

  private async openAfterRotation(): Promise<void> {
    await this.session.load(true);

    this.lifetime.signal.throwIfAborted();

    if (this.session.full()) {
      await this.finish();

      return;
    }

    this.operation.set(null);
    this.step.set('email');
    this.action.setError(expired, true);
  }

  private async finish(): Promise<void> {
    const vaults = this.vaults();
    let target = '/personal';

    if (vaults.length && vaults.every(({ kind }) => kind === 'family')) {
      target = '/household';
    }

    await this.router.navigateByUrl(target, {
      replaceUrl: true,
      info: this.operation() ? 'passkey-recovery' : undefined,
    });
  }

  private operationSignal({ expiresAt }: RecoveryOperation, abortSignal: AbortSignal): AbortSignal {
    return AbortSignal.any([abortSignal, AbortSignal.timeout(Math.max(0, Date.parse(expiresAt) - Date.now()))]);
  }

  private readChallenge(view: Window): EmailChallenge | null {
    try {
      const pending = JSON.parse(view.sessionStorage.getItem(savedChallenge) ?? 'null') as EmailChallenge | null;

      return pending && typeof pending.flowId === 'string' && Number.isFinite(pending.resendAt) ? pending : null;
    } catch {
      return null;
    }
  }

  private saveChallenge(view: Window, pending: EmailChallenge): void {
    this.pending.set(pending);
    this.now.set(Date.now());

    try {
      view.sessionStorage.setItem(savedChallenge, JSON.stringify(pending));
    } catch {
      // This tab can still verify the code when storage is disabled.
    }
  }

  private clearOperation(view: Window): void {
    this.clearFields();
    this.operation.set(null);
    this.forgetChallenge(view);
  }

  private forgetChallenge(view: Window): void {
    this.pending.set(null);
    this.canAddFactor.set(false);

    try {
      view.sessionStorage.removeItem(savedChallenge);
    } catch {
      // There is no saved challenge when storage is disabled.
    }
  }

  private clearFields(): void {
    this.email = '';
    this.emailCode = '';
    this.emailEntry()?.fields().reset({ email: '' });
    this.codeEntry()?.fields().reset({ code: '' });
  }

  private run(name: string, work: (view: Window, abortSignal: AbortSignal) => Promise<void>): void {
    const view = this.view;
    const abortSignal = this.lifetime.signal;

    if (!view || !('fetch' in view)) {
      return;
    }

    void this.action.run(
      async () => {
        try {
          if (!view.navigator.onLine) {
            this.action.setError(offline, true);

            return;
          }

          if (['create', 'confirm'].includes(name) && !this.supportsPasskeys(view)) {
            this.action.setError(unavailable, true);

            return;
          }

          // The shared session reader may have invalidated its token after reconnecting.
          const operation = this.operation();

          if (operation && !this.session.full()) {
            this.acceptToken(operation);
          }

          await work(view, abortSignal);
        } catch (error) {
          await this.reportError(error, abortSignal);
        }
      },
      { name, signal: abortSignal, queueBeforeReady: name === 'open' },
    );
  }

  private supportsPasskeys(view: Window): boolean {
    return 'PublicKeyCredential' in view && Boolean(view.navigator.credentials);
  }

  private unavailablePasskey(error: unknown): boolean {
    return (
      (error instanceof DOMException && ['NotSupportedError', 'SecurityError'].includes(error.name)) ||
      (error instanceof Error && error.message === 'passkey_unavailable')
    );
  }

  private async reportError(error: unknown, abortSignal: AbortSignal): Promise<void> {
    if (abortSignal.aborted) {
      return;
    }

    if (error instanceof DOMException && ['NotAllowedError', 'AbortError', 'TimeoutError'].includes(error.name)) {
      this.action.setError($localize`:@@replacePromptDismissed:Passkey prompt closed. Try again.`, true);
    } else if (error instanceof DOMException && error.name === 'InvalidStateError') {
      this.action.setError($localize`:@@replaceOtherProvider:Choose another device or passkey provider.`, true);
    } else if (this.unavailablePasskey(error)) {
      this.action.setError(unavailable, true);
    } else if (error instanceof TypeError || (error instanceof HttpErrorResponse && error.status === 0)) {
      this.action.setError(offline, true);
    } else if (error instanceof HttpErrorResponse && error.error?.error === 'vault_backup_required') {
      await this.check(abortSignal);
    } else {
      throw error;
    }
  }

  private readonly initialize = afterNextRender(() => {
    const view = this.view;

    if (!view) {
      return;
    }

    const timer = view.setInterval(() => this.now.set(Date.now()), 1000);

    view.addEventListener(
      'pagehide',
      () => {
        this.clearFields();
        this.lifetime.abort();
      },
      { signal: this.lifetime.signal, once: true },
    );
    const restorePage = (event: PageTransitionEvent) => {
      if (event.persisted) {
        view.location.reload();
      }
    };

    view.addEventListener('pageshow', restorePage);
    this.destroyRef.onDestroy(() => {
      this.clearFields();
      this.lifetime.abort();
      view.clearInterval(timer);
      view.removeEventListener('pageshow', restorePage);
    });

    this.open();
  });
}
