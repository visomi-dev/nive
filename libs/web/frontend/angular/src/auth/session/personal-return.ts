export const personalPath =
  /^\/personal(?:\/(?:movements(?:\/(?:detail|edit|add(?:\/(?:expense|income|transfer|import))?))?|accounts(?:\/(?:add|detail))?|budget(?:\/(?:add|detail|carryover|payments))?|goals(?:\/(?:add|detail))?|debts(?:\/(?:add|detail))?|shopping(?:\/(?:add|detail))?))?\/?$/;

const storageKey = 'nive:personal-return';

export function rememberPersonalFragment(view: Window | null, url: string): void {
  const [path, fragment] = url.split('#', 2);

  if (!view || !personalPath.test(path.split('?')[0])) {
    return;
  }

  try {
    if (fragment) {
      view.sessionStorage.setItem(storageKey, url);
    } else {
      view.sessionStorage.removeItem(storageKey);
    }
  } catch {
    // The fixed route still works if tab storage is disabled.
  }
}

export function takePersonalReturn(view: Window | null, url: string): string | undefined {
  if (!view || !personalPath.test(url.split(/[?#]/, 1)[0])) {
    return;
  }

  try {
    const pending = view.sessionStorage.getItem(storageKey);

    view.sessionStorage.removeItem(storageKey);

    if (pending && !url.includes('#') && personalDestination(pending) === personalDestination(url)) {
      return pending;
    }
  } catch {
    // The current route is already a valid destination.
  }

  return undefined;
}

function personalDestination(path: string): string {
  const { pathname, searchParams } = new URL(path, 'https://internal.invalid');

  searchParams.sort();

  return `${pathname}?${searchParams}`;
}
