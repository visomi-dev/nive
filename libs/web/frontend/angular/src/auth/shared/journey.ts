import { DOCUMENT } from '@angular/common';
import { DestroyRef, Service, inject, signal } from '@angular/core';

import { DocumentNavigation } from '../../shared/document-navigation';
import type { GoogleAccountPending } from '../google/google';
import type { Pending, SessionSnapshot } from '../session/models';

export type ChallengePurpose = 'password' | 'email' | 'google' | 'reset' | 'recovery';
export type Challenge = Pending & { purpose: ChallengePurpose; factor?: 'email' | 'totp'; sentAt: number };

@Service({ autoProvided: false })
export class Journey {
  private readonly view = inject(DOCUMENT).defaultView;
  private readonly navigation = inject(DocumentNavigation);
  private readonly destroyRef = inject(DestroyRef);

  private readonly current = signal<Challenge | null>(null);

  // A successful registration response is the evidence that this identity is new.
  private registeredAccount: string | undefined;

  readonly googleAccount = signal<GoogleAccountPending | null>(null);

  readonly challenge = this.current.asReadonly();

  start(purpose: ChallengePurpose, pending: Pending & { factor?: 'email' | 'totp' }): void {
    this.current.set({ ...pending, purpose, sentAt: Date.now() });
  }

  recordSignup(session: SessionSnapshot): void {
    this.registeredAccount = session.access === 'unverified' ? session.user?.id : undefined;
  }

  verifiedSignupAccount(session: SessionSnapshot): string | undefined {
    const user = session.user;

    return session.access === 'full' && user?.emailVerified && user.id === this.registeredAccount ? user.id : undefined;
  }

  clearAfterNavigation(): void {
    const view = this.view;

    if (view && this.navigation.pending() && !this.destroyRef.destroyed) {
      // Keep the completed form painted until the browser leaves this document.
      const clear = () => this.clear();

      view.addEventListener('pagehide', clear, { once: true });
      this.destroyRef.onDestroy(() => view.removeEventListener('pagehide', clear));

      return;
    }

    this.clear();
  }

  clear(): void {
    this.current.set(null);
    this.googleAccount.set(null);
    this.registeredAccount = undefined;
  }
}
