import { DOCUMENT } from '@angular/common';
import { Service, afterNextRender, inject, signal } from '@angular/core';

type PrfSupport = 'checking' | 'available' | 'unknown' | 'unavailable';

export function canTryPrf(support: PrfSupport): boolean {
  return support === 'available' || support === 'unknown';
}

/** Client support is advisory; only a successful PRF ceremony proves authenticator support. */
@Service()
export class UnlockCapabilities {
  private readonly document = inject(DOCUMENT);

  private readonly support = signal<PrfSupport>('checking');

  readonly prf = this.support.asReadonly();

  unavailable(): void {
    this.support.set('unavailable');
  }

  private async checkPrfSupport(): Promise<void> {
    const view = this.document.defaultView;
    const credential = view?.PublicKeyCredential;

    if (!view?.navigator.credentials?.create || !view.navigator.credentials.get || !credential) {
      this.unavailable();

      return;
    }

    try {
      const capabilities = await credential.getClientCapabilities?.();

      if (capabilities) {
        this.support.set(capabilities['extension:prf'] === true ? 'available' : 'unavailable');
      } else {
        this.support.set('unknown');
      }
    } catch {
      // A failed capability probe is not proof that a credential cannot perform PRF.
      this.support.set('unknown');
    }
  }

  private readonly initialize = afterNextRender(() => {
    // The client capability probe runs after rendering without blocking it.
    void this.checkPrfSupport();
  });
}
