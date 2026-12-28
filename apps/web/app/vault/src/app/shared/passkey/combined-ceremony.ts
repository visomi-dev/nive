import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { VerifyHeading } from '@nive/web-angular/auth/shared/verify-heading/verify-heading';
import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, DestroyRef, afterNextRender, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { AuthShell } from '@nive/web-angular/auth/shared/auth-shell/auth-shell';
import { CodeEntry } from '@nive/web-angular/auth/shared/code-entry/code-entry';
import { EmailEntry } from '@nive/web-angular/auth/shared/email-entry/email-entry';
import { ResendCode } from '@nive/web-angular/auth/shared/resend/resend';
import { Email } from '@nive/web-angular/auth/email/email';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import type { Pending } from '@nive/web-angular/auth/session/models';
import { Session } from '@nive/web-angular/auth/session/session';
import { DocumentNavigation } from '@nive/web-angular/shared/document-navigation';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';
import { Button, Heading, Link, Text } from '@nive/web-angular/ui';

import { HomeOpening } from '../../home/opening/home-opening';
import { loadHome, loadHomeLayout } from '../../home/opening/home-loaders';
import { vaultStorageKey } from '../storage/local-data';

import { clearCombinedPrf, preferCombinedPin, retainCombinedPrf } from './combined-prf';
import { CombinedPasskey, type CombinedRegistration } from './combined-passkey';
import type { CombinedEvaluation } from './combined-webauthn';
import { knowsPasskey, rememberPasskey, shouldAskForPasskey, type PasskeyAttempt } from './passkey-entry-policy';
import { PasskeyEntry } from './passkey-entry/passkey-entry';

const registrationKey = vaultStorageKey('nive:combined-registration:v1');
const emailKey = vaultStorageKey('nive:combined-email:v1');

@Component({
  selector: 'app-combined-ceremony',
  imports: [
    AuthShell,
    PasskeyEntry,
    WelcomeArt,
    NavigationHeading,
    Heading,
    Button,
    Link,
    Text,
    EmailEntry,
    CodeEntry,
    AuthFeedback,
    ResendCode,
    ActionRow,
    VerifyHeading,
  ],
  providers: [Action, AuthHttp, AuthNavigation, Email, Journey, CombinedPasskey],
  templateUrl: './combined-ceremony.html',
})
export class CombinedCeremony {
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly session = inject(Session);
  private readonly keys = inject(CombinedPasskey);
  private readonly email = inject(Email);
  private readonly journey = inject(Journey);
  private readonly documentNavigation = inject(DocumentNavigation);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  private readonly view = this.document.defaultView;
  private readonly lifetime = new AbortController();

  private request?: AbortController;
  private evaluation?: CombinedEvaluation;
  private evaluationSession?: AbortSignal;
  private signInCredential?: string;
  private stepUpIntent?: string;
  private attempt: PasskeyAttempt = 'none';
  private signedOut = false;

  protected readonly navigation = inject(AuthNavigation);
  protected readonly links = inject(SurfaceLinks);
  protected readonly action = inject(Action);
  protected readonly opening = inject(HomeOpening);

  protected readonly ready = signal(false);
  protected readonly registered = signal<CombinedRegistration | null>(null);
  protected readonly usePin = signal(false);
  protected readonly restartAvailable = signal(false);
  protected readonly confirming = signal(false);

  protected readonly google = computed(() => this.session.providers()?.google?.enabled === true);
  protected readonly address = computed(() => this.session.user()?.email);
  protected readonly signupAlternative = computed(() =>
    this.navigation.authEntryLink(this.google() ? '/auth/sign-up/other' : '/auth/sign-up/password'),
  );
  protected readonly entryLinks = computed(() => {
    const query = new URLSearchParams(this.navigation.returnQuery());

    return {
      other: this.navigation.authEntryLink(this.google() ? '/auth/sign-in/other' : '/auth/sign-in/password'),
      recovery: this.links.href('vault', `/passkey/recovery${query.size ? `?${query}` : ''}`),
      signup: this.navigation.combinedPasskeyLink('sign-up'),
    };
  });
  protected readonly access = computed(() => this.session.snapshot().access);

  protected readonly signup = this.route.snapshot.data['signup'] === true;
  protected readonly entry = computed(() => !this.signup && !this.confirming());

  protected readonly createLabel = $localize`:@@signupCreateAccount:Create my account`;
  protected readonly pending = this.journey.challenge;

  protected register(email: string): void {
    this.run('register', async (view, abortSignal) => {
      const { registration, evaluation } = await this.keys.create(view, email, abortSignal);

      try {
        this.registered.set(registration);
        view.sessionStorage.setItem(registrationKey, JSON.stringify(registration));

        await this.verifyRegistration(view, registration, abortSignal);

        this.holdSecret(evaluation);
      } catch (error) {
        evaluation.discard();

        throw error;
      }
    });
  }

  protected resume(): void {
    this.run('resume', async (view, abortSignal) => {
      const pending = this.registered();

      if (pending) {
        try {
          await this.verifyRegistration(view, pending, abortSignal, true);
        } catch (error) {
          const code: unknown = error instanceof HttpErrorResponse ? error.error?.error : undefined;

          if (code === 'registration_uncommitted') {
            this.restartAvailable.set(true);

            return;
          }

          if (code !== 'challenge_invalid') {
            throw error;
          }

          this.restartAvailable.set(true);

          await this.authenticate(view, abortSignal, pending.response.id);
        }
      }
    });
  }

  protected startOver(): void {
    this.clearSecret();
    clearCombinedPrf(this.view);
    this.view?.sessionStorage.removeItem(registrationKey);
    this.view?.sessionStorage.removeItem(emailKey);
    this.journey.clear();
    this.registered.set(null);
    this.restartAvailable.set(false);
    this.action.reset();
  }

  protected requestCode(): void {
    this.run('email', (view) => this.requestVerificationIfNeeded(view));
  }

  protected saveResentCode(): void {
    const pending = this.pending();

    if (this.view && pending) {
      this.recordEmail(this.view, pending);
    }
  }

  protected verifyEmail(code: string): void {
    this.run('verify', async (view) => {
      const pending = this.pending();

      if (!pending) {
        return;
      }

      await this.email.verify(pending.flowId, code);

      view.sessionStorage.removeItem(emailKey);
      this.journey.clear();

      if (this.signup && this.evaluation?.keys.personal) {
        await this.finishSignup(view);
      } else if (!this.signup) {
        const id = this.signInCredential;

        await this.completeSignIn(view, id);
      }
    });
  }

  protected evaluate(): void {
    this.run('evaluate', async (view, abortSignal) => {
      const id = this.registered()?.response.id;

      if (id) {
        await this.authenticate(view, abortSignal, id);
      }

      if (this.evaluation?.keys.personal) {
        await this.finishSignup(view);
      } else {
        this.usePin.set(true);
      }
    });
  }

  protected finishWithPin(): void {
    this.run('pin', (view) => this.finishSignup(view));
  }

  protected signIn(automatic = false): void {
    if (this.action.busy() || !this.ready()) {
      return;
    }

    this.attempt = 'asked';
    this.run('sign-in', async (view, abortSignal) => {
      const destination = this.destination();
      const returnTo = this.navigation.returnPath();
      const enteringHome = this.entry() && !destination && (!returnTo || /^\/home(?:[?#]|$)/.test(returnTo));
      const accepted = enteringHome ? () => this.opening.begin(this.entryLinks()) : undefined;
      let id: string;

      try {
        const credential = await this.authenticate(view, abortSignal, {
          accountOnly: Boolean(this.stepUpIntent ?? destination),
          accepted,
        });

        id = credential;
      } catch (error) {
        if (!this.entry()) {
          throw error;
        }

        const wasAccepted = this.opening.pending();

        this.opening.cancel();
        this.discardFailedRequest(view, error, abortSignal);

        if (abortSignal.aborted) {
          return;
        }

        if (automatic && !wasAccepted) {
          this.attempt = 'dismissed';

          return;
        }

        this.action.setError(
          $localize`:@@passkeyEntryFailed:We couldn’t sign you in. Try again or use another way to sign in.`,
          true,
        );

        return;
      }

      this.signInCredential = id;

      if (this.session.snapshot().access === 'unverified') {
        this.opening.cancel();

        await this.requestVerificationIfNeeded(view);

        return;
      }

      try {
        await this.completeSignIn(view, id);
      } catch (error) {
        this.opening.cancel();

        throw error;
      }
    });
  }

  protected cancelEntryPrompt(): void {
    this.request?.abort();
    this.opening.cancel();
  }

  private async completeSignIn(view: Window, id: string | undefined): Promise<void> {
    if (!this.session.full()) {
      this.opening.cancel();

      return;
    }

    const returnTo = this.navigation.returnPath();
    const destination = this.destination();

    if (destination) {
      this.clearSecret();
      this.handoff(view, destination, returnTo);

      return;
    }

    if (id) {
      this.transferSecret(view, id);
    }

    const fallback = this.entry() && !returnTo ? '/home' : '/vault?open=combined';
    const target = returnTo && (this.stepUpIntent || returnTo !== '/vault') ? returnTo : fallback;

    this.opening.watch(this.session.cancellation());
    this.opening.watchLock(this.session.user()?.id);

    const navigated = await this.router.navigateByUrl(target, { replaceUrl: true });

    if (!navigated) {
      this.opening.cancel();
    }
  }

  private run(name: string, work: (view: Window, abortSignal: AbortSignal) => Promise<void>): void {
    const view = this.view;

    if (view && this.ready()) {
      void this.action.run(
        async () => {
          const request = new AbortController();
          const abortSignal = AbortSignal.any([this.lifetime.signal, request.signal]);

          this.request = request;

          try {
            await work(view, abortSignal);
          } catch (error) {
            this.discardFailedRequest(view, error, abortSignal);

            throw error;
          } finally {
            this.request = undefined;
          }
        },
        { name },
      );
    }
  }

  private discardFailedRequest(view: Window, error: unknown, abortSignal: AbortSignal): void {
    this.clearSecret();

    if (
      !abortSignal.aborted &&
      error instanceof DOMException &&
      ['AbortError', 'NotAllowedError'].includes(error.name)
    ) {
      clearCombinedPrf(view);
    }
  }

  private async verifyRegistration(
    view: Window,
    registration: CombinedRegistration,
    abortSignal: AbortSignal,
    resume = false,
  ): Promise<void> {
    const result = await this.keys.register(registration, abortSignal, resume);

    abortSignal.throwIfAborted();

    rememberPasskey(view);

    if (result.flowId && result.expiresAt) {
      this.recordEmail(view, { flowId: result.flowId, expiresAt: result.expiresAt });
    }
  }

  private async authenticate(
    view: Window,
    abortSignal: AbortSignal,
    options: string | { accountOnly?: boolean; accepted?: () => void },
  ): Promise<string> {
    const requested = typeof options === 'string' ? { only: options } : options;
    const { id, evaluation } = await this.keys.authenticate(view, abortSignal, {
      ...requested,
      intent: this.stepUpIntent,
    });

    this.holdSecret(evaluation);

    rememberPasskey(view);

    if (typeof options === 'string' && this.access() === 'unverified') {
      await this.requestVerificationIfNeeded(view);
    }

    return id;
  }

  private async requestVerificationIfNeeded(view: Window): Promise<void> {
    if (this.pending()) {
      return;
    }

    const pending = await this.email.request();

    this.recordEmail(view, pending);
  }

  private recordEmail(view: Window, pending: Pending): void {
    this.journey.start('email', pending);
    view.sessionStorage.setItem(emailKey, JSON.stringify({ ...pending, ownerId: this.session.user()?.id }));
  }

  private async finishSignup(view: Window): Promise<void> {
    const owner = this.session.user()?.id;

    if (!owner || !this.session.full()) {
      return;
    }

    const destination = this.destination();
    const returnTo = this.navigation.returnPath();

    if (destination) {
      this.clearSecret();
      view.sessionStorage.removeItem(registrationKey);
      this.handoff(view, destination, returnTo);

      return;
    }

    const id = this.registered()?.response.id;

    if (id && this.evaluation?.keys.personal) {
      this.transferSecret(view, id);
    } else if (this.signup) {
      preferCombinedPin(view, owner);
    }

    view.sessionStorage.removeItem(registrationKey);

    await this.router.navigateByUrl(returnTo ?? '/welcome', { replaceUrl: true });
  }

  private destination(): 'auth' | 'app' | null {
    const requested = this.route.snapshot.queryParamMap.get('to');

    if (requested === 'auth') {
      return 'auth';
    }

    const returnTo = this.navigation.returnPath();
    const account = returnTo && /^\/(?:account|security|admin)(?:[/?]|$)/.test(returnTo);

    return account || requested === 'app' ? 'app' : null;
  }

  private handoff(view: Window, destination: 'auth' | 'app', returnTo: string | null): void {
    const origin = this.links.origin(destination);

    if (!origin) {
      return;
    }

    const lang = view.location.pathname.split('/')[1];
    const path = destination === 'auth' ? '/auth/sign-in' : (returnTo ?? '/account');
    const query = new URLSearchParams({ lang, from: 'vault', returnTo: `/${lang}${path}` });

    const intent = this.stepUpIntent ? `#${this.stepUpIntent}` : '';

    this.documentNavigation.start(`${origin}/handoff/start?${query}${intent}`, { replace: true });
  }

  private transferSecret(view: Window, credentialId: string): void {
    const ownerId = this.session.user()?.id;
    const evaluation = this.evaluation;

    this.evaluation = undefined;
    this.clearSecret();

    if (ownerId && evaluation) {
      retainCombinedPrf(view, ownerId, credentialId, evaluation, this.session.cancellation());
    } else {
      evaluation?.discard();
    }
  }

  private holdSecret(evaluation: CombinedEvaluation): void {
    this.clearSecret();
    const session = this.session.cancellation();

    if (this.lifetime.signal.aborted || session.aborted || Date.now() >= evaluation.expiresAt) {
      evaluation.discard();

      return;
    }

    this.evaluation = evaluation;
    this.evaluationSession = session;
    session.addEventListener('abort', this.clearSecret, { once: true });
  }

  private tryAutomaticSignIn(view: Window): void {
    if (
      this.entry() &&
      shouldAskForPasskey({
        knownBrowser: knowsPasskey(view),
        anonymous: this.session.status() === 'ready' && this.access() === 'anonymous',
        visible: this.document.visibilityState === 'visible',
        online: view.navigator.onLine,
        signedOut: this.signedOut,
        stepUp: Boolean(this.stepUpIntent),
        attempt: this.attempt,
      })
    ) {
      this.signIn(true);
    }
  }

  private bindAutomaticSignIn(view: Window): void {
    const current = new URL(view.location.href);

    this.signedOut = current.searchParams.get('signedOut') === '1';

    if (this.signedOut) {
      current.searchParams.delete('signedOut');
      view.history.replaceState(view.history.state, '', current);
    }

    const tryAgain = () => this.tryAutomaticSignIn(view);
    const options = { signal: this.lifetime.signal };

    this.document.addEventListener('visibilitychange', tryAgain, options);
    view.addEventListener('online', tryAgain, options);
    this.tryAutomaticSignIn(view);
  }

  private readonly clearSecret = () => {
    this.evaluation?.discard();
    this.evaluation = undefined;
    this.evaluationSession?.removeEventListener('abort', this.clearSecret);
    this.evaluationSession = undefined;
  };

  private warmHome(view: Window): void {
    const preload = () => {
      if (!this.lifetime.signal.aborted && view.navigator.onLine) {
        // The entry uses lighter weights. Warm the balance face with the Home chunks.
        void Promise.allSettled([loadHomeLayout(), loadHome(), this.document.fonts.load('800 1rem Manrope')]);
      }
    };

    if (!view.requestIdleCallback) {
      preload();

      return;
    }

    const task = view.requestIdleCallback(preload);

    this.destroyRef.onDestroy(() => view.cancelIdleCallback(task));
  }

  private readonly initialize = afterNextRender(() => {
    const view = this.view;

    if (!view) {
      return;
    }

    if (!this.signup && /^#[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(view.location.hash)) {
      this.stepUpIntent = view.location.hash.slice(1);
      this.confirming.set(true);
      view.history.replaceState(view.history.state, '', view.location.pathname + view.location.search);
    }

    view.addEventListener(
      'pagehide',
      () => {
        this.request?.abort();
        this.clearSecret();
      },
      { signal: this.lifetime.signal },
    );

    this.destroyRef.onDestroy(() => {
      this.lifetime.abort();
      this.clearSecret();
    });

    void this.session.load().then(() => {
      if (this.lifetime.signal.aborted) {
        return;
      }

      if (this.signup) {
        this.registered.set(readSaved<CombinedRegistration>(view, registrationKey));
      }

      const pending = readSaved<Pending & { ownerId: string }>(view, emailKey);

      if (pending && this.session.user()?.id === pending.ownerId && Date.parse(pending.expiresAt) > Date.now()) {
        this.journey.start('email', pending);
      }

      this.ready.set(true);

      if (!this.entry()) {
        return;
      }

      this.bindAutomaticSignIn(view);
      this.warmHome(view);
    });
  });
}

function readSaved<T>(view: Window, key: string): T | null {
  try {
    return JSON.parse(view.sessionStorage.getItem(key) ?? 'null') as T | null;
  } catch {
    return null;
  }
}
