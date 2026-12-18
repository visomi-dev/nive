import { DOCUMENT } from '@angular/common';
import { Service, inject } from '@angular/core';
import { keyDomainId, type WrappingContext } from '@visomi-stack/shared-db';

export function mainVaultOrigin(document?: Document | null): string | undefined {
  return document?.querySelector?.<HTMLMetaElement>('meta[name="vault-main-origin"]')?.content;
}

function completionKey(owner: string, origin: string): string {
  return `nive:custody-migration:${origin}:${owner}`;
}

@Service()
export class CustodyMigration {
  private readonly document = inject(DOCUMENT);

  private exchange?: {
    owner: string;
    nonce: string;
    frame: HTMLIFrameElement;
    origin: string;
    ready: Promise<string[]>;
  };

  async prepare(owner: string, signal: AbortSignal): Promise<void> {
    const view = this.document.defaultView;
    const origin = mainVaultOrigin(this.document);

    if (!view || !origin || !view.navigator.onLine || signal.aborted) {
      return;
    }

    if (this.exchange?.owner === owner) {
      await this.exchange.ready;

      return;
    }

    try {
      if (view.sessionStorage.getItem(completionKey(owner, origin)) === 'complete') {
        return;
      }
    } catch {
      // Migration still works in this document when session storage is unavailable.
    }

    const nonce = view.crypto.randomUUID();
    const frame = this.document.createElement('iframe');

    frame.hidden = true;
    frame.sandbox.add('allow-scripts', 'allow-same-origin');
    const url = new URL('/vault-migration', origin);

    // The fragment supplies the challenge without sending it to the server.
    url.hash = nonce;
    frame.src = url.href;

    const ready = this.transfer(view, { frame, owner, nonce, origin }, signal).catch(() => {
      frame.remove();

      return [];
    });

    this.exchange = { owner, nonce, frame, origin, ready };
    signal.addEventListener(
      'abort',
      () => {
        if (this.exchange?.frame === frame) {
          this.exchange = undefined;
        }

        frame.remove();
      },
      { once: true },
    );

    await ready;
  }

  verifiedPrimary(binding: WrappingContext, unlock?: object): void {
    if (!unlock || !('binding' in unlock)) {
      this.verified(binding);
    }
  }

  verified(binding: WrappingContext): void {
    const exchange = this.exchange;

    if (exchange?.owner !== binding.ownerId || exchange.origin !== binding.origin) {
      return;
    }

    const id = keyDomainId(binding.ownerId, binding.key);

    void exchange.ready.then((committed) => {
      if (this.exchange === exchange && committed.includes(id)) {
        exchange.frame.contentWindow?.postMessage({ action: 'verified', nonce: exchange.nonce, id }, exchange.origin);
      }
    });
  }

  private async transfer(
    view: Window,
    { frame, owner, nonce, origin }: { frame: HTMLIFrameElement; owner: string; nonce: string; origin: string },
    session: AbortSignal,
  ): Promise<string[]> {
    const sdk = await import('@visomi-stack/web-frontend-db/storage');

    session.throwIfAborted();
    const received = new AbortController();
    const signal = AbortSignal.any([session, received.signal, AbortSignal.timeout(3500)]);

    const snapshot = await new Promise<ReturnType<typeof sdk.custodyReply.parse>['snapshot']>((resolve) => {
      let loaded = false;
      let ready = false;
      let requested = false;
      const request = () => {
        if (!loaded || !ready || requested) {
          return;
        }

        requested = true;
        frame.contentWindow?.postMessage({ action: 'read', nonce, owner }, origin);
      };

      frame.addEventListener(
        'load',
        () => {
          loaded = true;
          request();
        },
        { once: true, signal },
      );

      view.addEventListener(
        'message',
        (event: MessageEvent<unknown>) => {
          if (event.origin !== origin || event.source !== frame.contentWindow) {
            return;
          }

          const handshake = sdk.custodyReady.safeParse(event.data);

          if (handshake.success && handshake.data.nonce === nonce) {
            ready = true;
            request();

            return;
          }

          const parsed = sdk.custodyReply.safeParse(event.data);

          if (!requested || !parsed.success || parsed.data.nonce !== nonce) {
            return;
          }

          resolve(parsed.data.snapshot);
          received.abort();
        },
        { signal },
      );

      signal.addEventListener('abort', () => resolve(null), { once: true });
      this.document.body.append(frame);
    });

    if (snapshot && !session.aborted) {
      const committed = await sdk.copyCustody(view.indexedDB, owner, origin, snapshot, session);

      if (committed.length) {
        const complete = (event: MessageEvent<unknown>) => {
          if (event.origin !== origin || event.source !== frame.contentWindow) {
            return;
          }

          const parsed = sdk.custodyComplete.safeParse(event.data);

          if (!parsed.success || parsed.data.nonce !== nonce) {
            return;
          }

          view.removeEventListener('message', complete);
          frame.remove();

          try {
            view.sessionStorage.setItem(completionKey(owner, origin), 'complete');
          } catch {
            // The completed exchange is still remembered in this document.
          }
        };

        view.addEventListener('message', complete, { signal: session });

        return committed;
      }
    }

    frame.remove();

    return [];
  }
}
