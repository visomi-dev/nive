import { signal } from '@angular/core';
import { VaultError } from '@visomi-stack/shared-db';

import type { VaultCeremony } from '../observability/vault-activity';
import { browserPrfUnlock } from '../shared/vault/local-unlock';

import type { VaultTemperature } from '@visomi-stack/web-shared-observability';

type PasskeyAction = 'continue' | 'approve' | 'finish';

/** Resumes a prepared assertion from the button click when the original gesture is no longer usable. */
export class ExamplePairingPasskey {
  private resume?: () => void;

  readonly action = signal<PasskeyAction | null>(null);

  constructor(
    private readonly view: Window,
    private readonly waiting: (prompted: boolean) => void = () => undefined,
  ) {}

  continue(): void {
    this.resume?.();
  }

  unlock(
    rpId: string,
    cancellation: AbortSignal,
    action: PasskeyAction,
    {
      requireClick = false,
      ceremony,
      temperature = 'cold',
    }: {
      requireClick?: boolean;
      ceremony?: VaultCeremony;
      temperature?: VaultTemperature;
    } = {},
  ) {
    return browserPrfUnlock(this.view, rpId, {
      cancellation,
      beforeAssertion: this.gesture(action, requireClick, ceremony),
      ...(ceremony && { credentials: ceremony.credentials(this.view, temperature) }),
    });
  }

  gesture(action: PasskeyAction, requireClick = false, ceremony?: VaultCeremony) {
    let prompted = requireClick;

    return (cancellation: AbortSignal, continuation = false): void | Promise<void> => {
      cancellation.throwIfAborted();
      const wait = prompted || continuation || !this.view.navigator.userActivation?.isActive;

      prompted = true;

      if (!wait) {
        this.waiting(true);

        return;
      }

      this.waiting(false);
      this.action.set(continuation ? 'continue' : action);

      return new Promise<void>((resolve, reject) => {
        const clear = () => {
          this.resume = undefined;
          this.action.set(null);
          cancellation.removeEventListener('abort', abort);
        };
        const abort = () => {
          clear();
          reject(new VaultError('cancelled'));
        };

        cancellation.addEventListener('abort', abort, { once: true });
        this.resume = () => {
          ceremony?.click();
          clear();
          this.waiting(true);
          resolve();
        };
      });
    };
  }
}
