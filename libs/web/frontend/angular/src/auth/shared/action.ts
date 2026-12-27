import { DOCUMENT, Location, isPlatformBrowser } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { DestroyRef, Service, afterNextRender, computed, Injector, inject, signal, PLATFORM_ID } from '@angular/core';
import { Router } from '@angular/router';

import { DocumentNavigation } from '../../shared/document-navigation';
import { webSurface } from '../../shared/web-surface';
import { SurfaceLinks } from '../../shared/surface-links';
import { Session } from '../session/session';
import { destination, safeReturnTo } from '../session/navigation';

import { CombinedStepUp } from './combined-step-up';

type ActionOptions = {
  signal?: AbortSignal;
  name?: string;
  queueBeforeReady?: boolean;
};

@Service({ autoProvided: false })
export class Action {
  private readonly document = inject(DOCUMENT);
  private readonly documentNavigation = inject(DocumentNavigation);
  private readonly links = inject(SurfaceLinks);
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly session = inject(Session);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);

  private readonly busyState = signal(false);
  private readonly ready = signal(false);
  private readonly errorState = signal('');
  private readonly errorFocusState = signal(0);
  private readonly noticeState = signal('');
  private readonly vaultBackupState = signal<string | null>(null);
  private readonly pendingState = signal<string | null>(null);
  private readonly leavingAction = signal<string | null>(null);

  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));

  private queuedWork: (() => void) | undefined;

  readonly departing = this.documentNavigation.pending;
  readonly busy = computed(() => !this.ready() || this.busyState() || this.departing());
  readonly pending = computed(() => this.pendingState() ?? (this.departing() ? this.leavingAction() : null));
  readonly loading = computed(() => !this.ready() || this.pending() === 'load');

  readonly error = this.errorState.asReadonly();
  readonly errorFocus = this.errorFocusState.asReadonly();
  readonly vaultBackupLink = this.vaultBackupState.asReadonly();
  readonly notice = this.noticeState.asReadonly();

  setProcessing(active: boolean): void {
    if (this.destroyRef.destroyed) {
      return;
    }

    this.busyState.set(active);
    this.pendingState.set(active ? 'google-button' : null);
  }

  setError(message: string, focus = false): void {
    if (this.destroyRef.destroyed) {
      return;
    }

    this.errorState.set(message);

    if (focus) {
      this.errorFocusState.update((value) => value + 1);
    }
  }

  setNotice(message: string): void {
    if (!this.destroyRef.destroyed) {
      this.noticeState.set(message);
    }
  }

  reset(): void {
    if (this.destroyRef.destroyed) {
      return;
    }

    this.busyState.set(false);
    this.pendingState.set(null);
    this.errorState.set('');
    this.vaultBackupState.set(null);
    this.noticeState.set('');
  }

  async run(work: () => Promise<void>, options: ActionOptions = {}): Promise<void> {
    const { signal: abortSignal, name, queueBeforeReady } = options;

    if (this.destroyRef.destroyed || abortSignal?.aborted) {
      return;
    }

    if (this.busy()) {
      if (queueBeforeReady) {
        await this.queueUntilReady(work, options);
      }

      return;
    }

    this.busyState.set(true);
    this.pendingState.set(name ?? null);
    this.errorState.set('');
    this.vaultBackupState.set(null);
    this.noticeState.set('');

    try {
      await work();
    } catch (error) {
      if (this.destroyRef.destroyed || abortSignal?.aborted) {
        return;
      }

      await this.handleError(error);
    } finally {
      if (!this.destroyRef.destroyed && !abortSignal?.aborted) {
        this.finish(name);
      }
    }
  }

  private finish(name?: string): void {
    this.leavingAction.set(this.departing() ? (name ?? null) : null);
    this.busyState.set(false);
    this.pendingState.set(null);
  }

  private async queueUntilReady(work: () => Promise<void>, options: ActionOptions): Promise<void> {
    if (this.ready() || !this.browser || this.queuedWork) {
      return;
    }

    return new Promise<void>((resolve, reject) => {
      const unregister = this.destroyRef.onDestroy(() => {
        this.queuedWork = undefined;
        resolve();
      });

      this.queuedWork = () => {
        unregister();
        void this.run(work, options).then(resolve, reject);
      };
    });
  }

  private async handleError(error: unknown): Promise<void> {
    const code: unknown = error instanceof HttpErrorResponse ? error.error?.error : null;

    switch (code) {
      case 'vault_backup_required': {
        const target = (error as HttpErrorResponse).error.body as { tenantId: string; scopeId: string };
        const tenantId = encodeURIComponent(target.tenantId);
        const scopeId = encodeURIComponent(target.scopeId);

        this.vaultBackupState.set(this.links.href('vault', `/vault/words#vault=${tenantId}/${scopeId}/${scopeId}`));

        this.errorState.set(
          $localize`:@@vaultRemovePasskeyBackupFirst:Save your 12 words before removing this passkey.`,
        );

        this.errorFocusState.update((value) => value + 1);

        break;
      }
      case 'last_access_method':
        this.setError($localize`:@@changeLastMethod:Add another way to sign in before removing this one.`, true);

        break;
      case 'change_proof_required':
        this.setError($localize`:@@changeProofExpired:Confirmation expired. Confirm again.`, true);

        break;
      case 'reauthentication_required': {
        if (this.session.full()) {
          const returnTo = safeReturnTo(this.router.url, this.location.prepareExternalUrl('/'));

          const started = await this.startStepUp(returnTo);

          if (started) {
            return;
          }

          const target = this.router.createUrlTree(['/auth/reauthenticate'], { queryParams: { returnTo } });

          await this.navigate(this.router.serializeUrl(target));
        } else {
          this.errorState.set(
            $localize`:@@authRestrictedExpired:This verification can’t continue. Sign out and start recovery again.`,
          );

          this.errorFocusState.update((value) => value + 1);
        }

        break;
      }
      case 'account_verification_required':
      case 'anonymous_session_required':
      case 'authentication_required':
      case 'session_expired':
        await this.session.load(true);

        await this.navigate(destination(this.session.snapshot()));

        break;
      default:
        this.errorState.set(errorMessage(error));
        this.errorFocusState.update((value) => value + 1);
    }
  }

  private async startStepUp(returnTo: string | null): Promise<boolean> {
    const surface = webSurface(this.document);

    if ((surface !== 'vault' && surface !== 'app') || !returnTo) {
      return false;
    }

    try {
      const started = await this.injector.get(CombinedStepUp).start(returnTo, surface);

      return started;
    } catch (failure) {
      this.errorState.set(errorMessage(failure));
      this.errorFocusState.update((value) => value + 1);

      return true;
    }
  }

  private async navigate(path: string): Promise<void> {
    const view = this.document.defaultView;
    const origin = this.links.origin('auth');

    if (view && origin && origin !== view.location.origin && path.startsWith('/auth/')) {
      this.documentNavigation.start(this.links.href('auth', path));

      return;
    }

    await this.router.navigateByUrl(path);
  }

  // Native controls remain disabled until their form bindings are hydrated.
  private readonly initialize = afterNextRender(() => {
    const queuedWork = this.queuedWork;

    this.queuedWork = undefined;
    this.ready.set(true);
    queuedWork?.();
  });
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message === 'authentication_unavailable') {
    return $localize`:@@authUnavailable:Sign-in is temporarily unavailable. Try again later.`;
  }

  if (error instanceof Error && ['NotAllowedError', 'AbortError'].includes(error.name)) {
    return $localize`:@@authCancelled:The request was canceled or you didn’t select a credential. Try again or choose another way to sign in.`;
  }

  if (
    error instanceof Error &&
    (error.message === 'passkey_unavailable' || ['NotSupportedError', 'SecurityError'].includes(error.name))
  ) {
    return $localize`:@@authPasskeyUnavailable:This browser can't use passkeys. Sign in with a code by email instead.`;
  }

  if (error instanceof HttpErrorResponse) {
    const code: unknown = error.error?.error;

    if (error.status === 0) {
      return $localize`:@@authNetworkError:We couldn’t connect to the sign-in service. Check your connection and try again.`;
    }

    if (error.status >= 500) {
      return $localize`:@@authUnavailable:Sign-in is temporarily unavailable. Try again later.`;
    }

    if (error.status === 429) {
      return $localize`:@@authRateLimited:Too many attempts. Wait a moment and try again.`;
    }

    if (code === 'csrf_invalid') {
      return $localize`:@@authCsrf:Your session changed. Try again.`;
    }

    if (error.status === 409) {
      return $localize`:@@authConflict:We couldn’t make this change. Keep a working sign-in method, refresh the page, and try again.`;
    }

    return $localize`:@@authProofInvalid:We couldn’t verify these details. Check them and try again, or start over if your request expired.`;
  }

  return $localize`:@@authOperationFailed:That didn't work. Try again or sign in another way.`;
}
