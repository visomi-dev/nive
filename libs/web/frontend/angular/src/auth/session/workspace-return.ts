import { householdPath, personalPath } from '@nive/web-navigation';

export { householdPath, personalPath } from '@nive/web-navigation';

export const vaultSettingsPath = /^\/vault\/(?:devices|words|delete)$/;

const storageKey = 'nive:workspace-return';

export function isWorkspacePath(path: string): boolean {
  return personalPath.test(path) || householdPath.test(path);
}

export function rememberWorkspaceFragment(view: Window | null, url: string): void {
  const [path, fragment] = url.split('#', 2);

  if (!view || !supportsFragmentReturn(path.split('?')[0])) {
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

export function takeWorkspaceReturn(view: Window | null, url: string): string | undefined {
  if (!view || !supportsFragmentReturn(url.split(/[?#]/, 1)[0])) {
    return;
  }

  try {
    const pending = view.sessionStorage.getItem(storageKey);

    view.sessionStorage.removeItem(storageKey);

    if (pending && !url.includes('#') && workspaceDestination(pending) === workspaceDestination(url)) {
      return pending;
    }
  } catch {
    // The current route is already a valid destination.
  }

  return undefined;
}

function supportsFragmentReturn(path: string): boolean {
  return isWorkspacePath(path) || vaultSettingsPath.test(path);
}

function workspaceDestination(path: string): string {
  const { pathname, searchParams } = new URL(path, 'https://internal.invalid');

  searchParams.sort();

  return `${pathname}?${searchParams}`;
}
