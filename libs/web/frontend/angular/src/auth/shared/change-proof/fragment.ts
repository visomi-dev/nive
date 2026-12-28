const sourceRoute =
  /^\/(?:en|es)\/(?:account|security\/(?:password|totp|recovery-codes|google|devices\/review)|auth\/google\/link)\/?$/;
const completionFragment = /^#(?:[A-Za-z0-9_-]{43}|change-cancelled)$/;
const vaultRoute = /^\/(?:en|es)\/vault\/(?:change-proof|google-confirm)\/?$/;
const googleRoute = /^\/(?:en|es)\/auth\/google\/confirm\/?$/;
const googleFragment = /^#(?:[A-Za-z0-9_-]{43}|google-cancelled)$/;
const fragments = new WeakMap<Window, string>();

export function captureChangeFragment(view: Window): void {
  const { pathname, search, hash } = view.location;
  const confirmation =
    vaultRoute.test(pathname) ||
    (sourceRoute.test(pathname) && completionFragment.test(hash)) ||
    (googleRoute.test(pathname) && googleFragment.test(hash));

  if (!(confirmation && hash)) {
    return;
  }

  fragments.set(view, hash.slice(1));
  view.history.replaceState(view.history.state, '', pathname + search);
}

export function takeChangeFragment(view: Window): string {
  const fragment = fragments.get(view) ?? '';

  fragments.delete(view);

  return fragment;
}
