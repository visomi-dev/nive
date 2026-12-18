import { DOCUMENT } from '@angular/common';
import { LOCALE_ID, Service, inject } from '@angular/core';
import { keyDomainId, type WrappingContext } from '@visomi-stack/shared-db';
import { webOrigin } from '@nive/web-angular/shared/web-surface';

export function legacyVaultOrigin(document?: Document | null): string | undefined {
  return document ? webOrigin(document, 'legacy-origin') : undefined;
}

type Exchange = {
  owner: string;
  nonce: string;
  popup: Window;
  origin: string;
  committed: string[];
};

@Service()
export class CustodyMigration {
  private readonly document = inject(DOCUMENT);
  private readonly locale = inject(LOCALE_ID).startsWith('es') ? 'es' : 'en';

  private exchange?: Exchange;

  async prepare(owner: string, session: AbortSignal): Promise<boolean> {
    const view = this.document.defaultView;
    const origin = legacyVaultOrigin(this.document);

    if (!view || !origin || !view.navigator.onLine || session.aborted) {
      return false;
    }

    this.exchange?.popup.close();
    const url = new URL(`/vault-migration?lang=${this.locale}`, origin);
    const popup = view.open(url, '_blank', 'popup,width=480,height=360');

    if (!popup) {
      return false;
    }

    const exchange: Exchange = { owner, nonce: view.crypto.randomUUID(), popup, origin, committed: [] };

    this.exchange = exchange;
    const close = () => {
      popup.close();

      if (this.exchange === exchange) {
        this.exchange = undefined;
      }
    };

    session.addEventListener('abort', close, { once: true });
    const sdk = import('@visomi-stack/web-frontend-db/storage');
    const received = new AbortController();
    const lifetime = AbortSignal.any([session, received.signal, AbortSignal.timeout(8000)]);

    try {
      const payload = await new Promise<string | null>((resolve) => {
        let requested = false;

        view.addEventListener(
          'message',
          (event: MessageEvent<unknown>) => {
            if (event.source !== popup || event.origin !== origin) {
              return;
            }

            if (!requested && event.data === 'custody-ready') {
              requested = true;
              popup.postMessage({ action: 'read', owner, nonce: exchange.nonce }, origin);

              return;
            }

            if (!requested || typeof event.data !== 'string') {
              return;
            }

            resolve(event.data);
            received.abort();
          },
          { signal: lifetime },
        );

        lifetime.addEventListener('abort', () => resolve(null), { once: true });
      });
      const storage = await sdk;
      const { parseCustodyReply, copyCustody, custodyComplete } = storage;
      const snapshot = payload && parseCustodyReply(payload, exchange.nonce);

      if (snapshot && this.exchange === exchange) {
        const committed = await copyCustody(view.indexedDB, owner, origin, snapshot, session);

        exchange.committed = committed;
      }

      if (exchange.committed.length) {
        view.addEventListener(
          'message',
          (event: MessageEvent<unknown>) => {
            if (event.source !== popup || event.origin !== origin) {
              return;
            }

            const result = custodyComplete.safeParse(event.data);

            if (result.success && result.data.nonce === exchange.nonce) {
              close();
            }
          },
          { signal: AbortSignal.any([session, AbortSignal.timeout(10 * 60_000)]) },
        );

        return true;
      }
    } catch {
      // The legacy copy stays available when the browser blocks or interrupts the transfer.
    }

    close();

    return false;
  }

  verifiedPrimary(binding: WrappingContext, unlock?: object): void {
    if (!unlock || !('binding' in unlock)) {
      this.verified(binding);
    }
  }

  verified(binding: WrappingContext): void {
    const exchange = this.exchange;

    if (exchange?.owner !== binding.ownerId || exchange.origin !== binding.origin || exchange.popup.closed) {
      return;
    }

    const id = keyDomainId(binding.ownerId, binding.key);

    if (exchange.committed.includes(id)) {
      exchange.popup.postMessage({ action: 'verified', nonce: exchange.nonce, id }, exchange.origin);
    }
  }
}
