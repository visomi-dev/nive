import { vaultStorageKey } from '../storage/local-data';

export type PasskeyAttempt = 'none' | 'asked' | 'dismissed';

type AutomaticPasskeyEntry = {
  knownBrowser: boolean;
  anonymous: boolean;
  visible: boolean;
  online: boolean;
  signedOut: boolean;
  stepUp: boolean;
  attempt: PasskeyAttempt;
};

export function shouldAskForPasskey({
  knownBrowser,
  anonymous,
  visible,
  online,
  signedOut,
  stepUp,
  attempt,
}: AutomaticPasskeyEntry): boolean {
  return knownBrowser && anonymous && visible && online && !signedOut && !stepUp && attempt === 'none';
}

const browserKey = vaultStorageKey('nive:passkey-used');

export function knowsPasskey(view: Window): boolean {
  try {
    return view.localStorage.getItem(browserKey) === 'true';
  } catch {
    return false;
  }
}

export function rememberPasskey(view: Window): void {
  try {
    view.localStorage.setItem(browserKey, 'true');
  } catch {
    // Manual sign-in works when storage is unavailable.
  }
}
