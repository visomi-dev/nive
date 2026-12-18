import { DOCUMENT } from '@angular/common';
import { Service, inject } from '@angular/core';
import { keyDomainId, type WrappingContext } from '@visomi-stack/shared-db';

export function mainVaultOrigin(document?: Document | null): string | undefined {
  return document?.querySelector?.<HTMLMetaElement>('meta[name="vault-main-origin"]')?.content;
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

    if (!view || !origin || signal.aborted) {
      return;
    }

    if (this.exchange?.owner === owner) {
      await this.exchange.ready;

      return;
    }

    const nonce = view.crypto.randomUUID();
    const frame = this.document.createElement('iframe');

    frame.hidden = true;
    frame.sandbox.add('allow-scripts', 'allow-same-origin');
    frame.src = new URL('/vault-migration', origin).href;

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

    this.document.body.append(frame);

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
    const signal = AbortSignal.any([session, AbortSignal.timeout(3500)]);

    const snapshot = await new Promise<ReturnType<typeof sdk.custodyReply.parse>['snapshot']>((resolve) => {
      // The bundle can finish loading before the lazy import on the parent.
      const retry = view.setInterval(() => {
        frame.contentWindow?.postMessage({ action: 'read', nonce, owner }, origin);
      }, 150);
      const finish = (value: ReturnType<typeof sdk.custodyReply.parse>['snapshot']) => {
        view.clearInterval(retry);
        resolve(value);
      };

      view.addEventListener(
        'message',
        (event: MessageEvent<unknown>) => {
          if (event.origin !== origin || event.source !== frame.contentWindow) {
            return;
          }

          const parsed = sdk.custodyReply.safeParse(event.data);

          if (parsed.success && parsed.data.nonce === nonce) {
            finish(parsed.data.snapshot);
          }
        },
        { signal },
      );

      signal.addEventListener('abort', () => finish(null), { once: true });
    });

    if (snapshot && !session.aborted) {
      return sdk.copyCustody(view.indexedDB, owner, origin, snapshot, session);
    }

    frame.remove();

    return [];
  }
}
