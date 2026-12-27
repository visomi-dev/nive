import { vaultStorageKey } from '../storage/local-data';

export type PasskeyAttempt = 'none' | 'asked' | 'dismissed';

type AutomaticPrompt = {
  visible: boolean;
  online: boolean;
  attempt: PasskeyAttempt;
};

type AutomaticPasskeyEntry = AutomaticPrompt & {
  knownBrowser: boolean;
  anonymous: boolean;
  signedOut: boolean;
  stepUp: boolean;
};

export function canAutomaticallyAskForPasskey({ visible, online, attempt }: AutomaticPrompt): boolean {
  return visible && online && attempt === 'none';
}

export function shouldAskForPasskey(entry: AutomaticPasskeyEntry): boolean {
  return (
    entry.knownBrowser && entry.anonymous && !entry.signedOut && !entry.stepUp && canAutomaticallyAskForPasskey(entry)
  );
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
