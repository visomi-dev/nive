import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { DestroyRef, InjectionToken, Service, inject, signal } from '@angular/core';
import { Router } from '@angular/router';

import { Session } from '../../session/session';
import { AuthHttp } from '../http';

import { changeProofStorageKey, clearChangeProofStorage } from './storage';

export type ChangeIntent =
  | { action: 'change-email' | 'unlink-google' | 'remove-passkey'; target: string }
  | { action: 'approve-device'; target: { requestId: string; kind: 'browser' | 'local-agent' } }
  | {
      action:
        | 'setup-totp'
        | 'remove-totp'
        | 'regenerate-recovery-codes'
        | 'add-password'
        | 'change-password'
        | 'remove-password'
        | 'link-google';
    };
export type ChangeProofRef = { operationId: string; verifier: string };
export type ConfirmedChange = { intent: ChangeIntent; proof: ChangeProofRef };
export type ProofMethod = 'passkey' | 'email' | 'totp';

type AvailableMethods = { methods: ProofMethod[]; waitingForAuthenticator: boolean; recoverPasskey: boolean };
type Started = { operationId: string; launchRef?: string };
type PendingChange = { intent: ChangeIntent; proof: ChangeProofRef };

export const localPasskeyConfirmation = new InjectionToken<(launchRef: string) => Promise<unknown>>(
  'Local passkey confirmation',
);

export const confirmationExpired = $localize`:@@changeProofExpired:Confirmation expired. Confirm again.`;

export function changeProofError(error: unknown, ...codes: string[]): boolean {
  return error instanceof HttpErrorResponse && codes.includes(error.error?.error);
}

function createVerifier(view: Window): string {
  const bytes = view.crypto.getRandomValues(new Uint8Array(32));

  return view
    .btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

@Service({ autoProvided: false })
export class ChangeProof {
  private readonly view = inject(DOCUMENT).defaultView;
  private readonly http = inject(AuthHttp);
  private readonly router = inject(Router);
  private readonly session = inject(Session);
  private readonly destroyRef = inject(DestroyRef);
  private readonly localPasskey = inject(localPasskeyConfirmation, { optional: true });

  private releaseCancellation?: () => void;
  private readonly restoreFromHistory = (() => {
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) {
        this.finish();
      }
    };

    this.view?.addEventListener('pageshow', restore);

    return this.destroyRef.onDestroy(() => {
      this.releaseCancellation?.();
      this.view?.removeEventListener('pageshow', restore);
    });
  })();

  private active: ChangeProofRef | undefined;
  private verifier: string | undefined;

  readonly intent = signal<ChangeIntent | null>(null);

  begin(intent: ChangeIntent): void {
    this.releaseCancellation?.();
    this.intent.set(intent);

    const cancellation = this.session.cancellation();
    const abort = () => {
      this.clear();
      this.intent.set(null);
    };

    cancellation.addEventListener('abort', abort, { once: true });
    this.releaseCancellation = () => cancellation.removeEventListener('abort', abort);
  }

  async methods(intent: ChangeIntent) {
    const available = await this.http.request<AvailableMethods>('POST', '/change-proof/methods', { intent });

    const passkeyUnavailable =
      available.methods.includes('passkey') && !(this.view?.navigator.credentials && this.view.isSecureContext);

    return {
      ...available,
      passkeyUnavailable,
      methods: passkeyUnavailable ? available.methods.filter((method) => method !== 'passkey') : available.methods,
    };
  }

  async start(intent: ChangeIntent, method: ProofMethod): Promise<ChangeProofRef | null> {
    const view = this.view!;

    this.verifier ??= createVerifier(view);

    const started = await this.http.request<Started>('POST', '/change-proof/start', {
      intent,
      method,
      verifier: this.verifier,
    });
    const proof = { operationId: started.operationId, verifier: this.verifier };

    this.active = proof;

    if (method === 'passkey') {
      if (!started.launchRef) {
        throw new Error('passkey_unavailable');
      }

      if (!this.localPasskey) {
        view.sessionStorage.setItem(changeProofStorageKey, JSON.stringify({ intent, proof }));

        await this.router.navigate(['/vault/change-proof'], { state: { changeProofLaunch: started.launchRef } });

        return null;
      }

      await this.localPasskey(started.launchRef);

      await this.verify(proof);
    }

    return proof;
  }

  verify(proof: ChangeProofRef, evidence: { code?: string } = {}): Promise<unknown> {
    return this.http.request('POST', '/change-proof/verify', { ...proof, ...evidence });
  }

  restore(actions: readonly ChangeIntent['action'][]): { pending?: PendingChange; outcome?: 'verified' | 'cancelled' } {
    const view = this.view;

    if (!view) {
      return {};
    }

    const { changeProofOutcome, ...history } = view.history.state ?? {};

    if (changeProofOutcome) {
      view.history.replaceState(history, '');
    }

    let pending: PendingChange | undefined;

    try {
      pending = JSON.parse(view.sessionStorage.getItem(changeProofStorageKey) ?? 'null') ?? undefined;
    } catch {
      // A tab can have storage disabled.
    }

    this.clear();

    const matches = pending?.intent && pending?.proof && actions.includes(pending.intent.action);

    if (!matches) {
      return {};
    }

    return { pending, outcome: changeProofOutcome === 'verified' ? 'verified' : 'cancelled' };
  }

  finish(): void {
    this.releaseCancellation?.();
    this.clear();
    this.intent.set(null);
  }

  cancel(proof = this.active): void {
    this.finish();

    if (proof) {
      void this.cancelPending(proof).catch(() => undefined);
    }
  }

  cancelPending(proof: ChangeProofRef): Promise<unknown> {
    return this.http.request('POST', '/change-proof/cancel', proof);
  }

  private clear(): void {
    this.active = undefined;
    this.verifier = undefined;

    clearChangeProofStorage(this.view);
  }
}

export function changeLabel(action: string, kind?: 'browser' | 'local-agent'): string {
  switch (action) {
    case 'change-email':
      return $localize`:@@authChangeEmail:Change email`;
    case 'add-password':
      return $localize`:@@changeAddPassword:Add a password`;
    case 'change-password':
      return $localize`:@@changePassword:Change password`;
    case 'remove-password':
      return $localize`:@@authRemovePassword:Remove password`;
    case 'setup-totp':
      return $localize`:@@changeManageAuthenticator:Manage authenticator app`;
    case 'remove-totp':
      return $localize`:@@authDisableTotp:Disable authenticator app`;
    case 'regenerate-recovery-codes':
      return $localize`:@@authReplaceCodes:Replace backup codes`;
    case 'link-google':
      return $localize`:@@authLinkGoogle:Link Google`;
    case 'unlink-google':
      return $localize`:@@authUnlinkGoogle:Unlink Google`;
    case 'remove-passkey':
      return $localize`:@@changeRemovePasskey:Remove passkey`;
    case 'approve-device':
      return kind === 'local-agent'
        ? $localize`:@@changeApproveAssistant:Approve your AI assistant`
        : $localize`:@@changeApproveDevice:Approve device`;
    default:
      return '';
  }
}
