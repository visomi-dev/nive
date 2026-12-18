import { signal } from '@angular/core';
import { VaultError } from '@visomi-stack/shared-db';

import { browserPrfUnlock } from '../shared/vault/local-unlock';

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
    }: {
      requireClick?: boolean;
    } = {},
  ) {
    return browserPrfUnlock(this.view, rpId, {
      cancellation,
      beforeAssertion: this.gesture(action, requireClick),
    });
  }

  gesture(action: PasskeyAction, requireClick = false) {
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
          clear();
          this.waiting(true);
          resolve();
        };
      });
    };
  }
}
