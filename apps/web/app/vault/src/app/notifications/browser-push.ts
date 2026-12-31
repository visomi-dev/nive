export type PushSupport = 'available' | 'install' | 'unsupported';
export type PushWindow = Window & typeof globalThis;
export type PushLocale = 'en' | 'es';
export type PushStatus = {
  publicKey: string | null;
  paymentReminders?: true;
  subscription: { endpoint: string; locale: PushLocale } | null;
};

export function isPhoneOrTablet(view: PushWindow): boolean {
  return (
    /Android|iPhone|iPad|iPod/i.test(view.navigator.userAgent) ||
    (view.navigator.platform === 'MacIntel' && view.navigator.maxTouchPoints > 1)
  );
}

export function pushSupport(view: PushWindow): PushSupport {
  if (view.PushManager && view.Notification && view.navigator.serviceWorker) {
    return 'available';
  }

  const { userAgent, platform, maxTouchPoints } = view.navigator;
  const ios = /iPhone|iPad|iPod/i.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1);
  const safari = /Safari/i.test(userAgent) && !/CriOS|FxiOS|EdgiOS|OPiOS/i.test(userAgent);
  const standalone =
    (view.navigator as Navigator & { standalone?: boolean }).standalone ??
    view.matchMedia('(display-mode: standalone)').matches;

  return !view.PushManager && ios && safari && !standalone ? 'install' : 'unsupported';
}

export async function localeRegistration(workers: ServiceWorkerContainer, scope: URL) {
  const registration = await workers.getRegistration(scope.href);

  return registration?.scope === scope.href &&
    registration.active?.scriptURL === new URL('app-shell-worker.js', scope).href
    ? registration
    : undefined;
}

export async function getPushSubscription(view: PushWindow, registration?: ServiceWorkerRegistration) {
  return view.Notification?.permission === 'granted' && registration
    ? registration.pushManager.getSubscription()
    : null;
}

export function applicationKey(publicKey: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(publicKey.replaceAll('-', '+').replaceAll('_', '/')), (character) =>
    character.charCodeAt(0),
  );
}

export async function subscribePush(registration: ServiceWorkerRegistration, publicKey: string) {
  return registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: applicationKey(publicKey) });
}

export function usesApplicationKey(subscription: PushSubscription, publicKey: string): boolean {
  const current = subscription.options.applicationServerKey;

  if (!current) {
    return true;
  }

  const expected = applicationKey(publicKey);

  return (
    current.byteLength === expected.length && new Uint8Array(current).every((byte, index) => byte === expected[index])
  );
}
