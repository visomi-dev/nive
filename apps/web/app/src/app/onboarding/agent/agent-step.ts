export function agentStep({
  signedIn,
  vault,
  showSignIn,
  agentEnrolled,
  browser,
}: {
  signedIn: boolean | null;
  vault: 'checking' | 'missing' | 'exists';
  showSignIn: boolean;
  agentEnrolled: boolean | null;
  browser: 'unlinked' | 'locked' | 'syncing' | 'synced';
}) {
  if (vault === 'checking' || signedIn === null) {
    return 'checking';
  }

  if (browser === 'locked') {
    return 'locked';
  }

  if (!signedIn) {
    return showSignIn ? 'sign-in' : 'install';
  }

  if (vault === 'missing') {
    return 'init';
  }

  if (agentEnrolled === null) {
    return 'checking';
  }

  if (!agentEnrolled) {
    return 'join';
  }

  if (browser === 'unlinked') {
    return 'pair';
  }

  return browser === 'synced' ? 'done' : 'syncing';
}
