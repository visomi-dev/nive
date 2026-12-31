import { PrfUnlock } from '@visomi-stack/web-frontend-db';
import { VaultError, type WrappingContext } from '@visomi-stack/shared-db';

import { clearCombinedPrf, retainCombinedPrf, retrySinglePrf, useSinglePrf } from '../passkey/combined-prf';
import { prfLifetime, type CombinedEvaluation } from '../passkey/combined-webauthn';

import { vaultLockChannel } from './vault-auto-lock';
import { verifyVaultPasskey } from './unlock-passkeys';
import type { VaultSession } from './vault-session';

export class LocalCombinedPrfUnavailable extends VaultError {
  constructor() {
    super('unsupported-prf');
  }
}

export function browserPrfUnlock(
  view: Window,
  rpId: string,
  options?: Partial<
    Pick<ConstructorParameters<typeof PrfUnlock>[0], 'cancellation' | 'beforeAssertion' | 'credentials' | 'onCancel'>
  >,
): PrfUnlock {
  const { location, navigator, crypto } = view;

  if (!view.isSecureContext || view.top !== view || location.hostname !== rpId) {
    throw new VaultError('origin-mismatch');
  }

  return new PrfUnlock({
    origin: location.origin,
    verification: verifyVaultPasskey(view),
    rpId,
    credentials: navigator.credentials,
    crypto,
    requireOfflineOwner: true,
    onCancel: () => clearCombinedPrf(view),
    ...options,
  });
}

export function devicePrfUnlock(
  view: Window | null,
  binding: WrappingContext,
  rpId: string,
  signal: AbortSignal,
  credentials?: CredentialsContainer,
) {
  if (!vaultOriginMatches(view, binding.origin)) {
    throw new VaultError('origin-mismatch');
  }

  return browserPrfUnlock(view, rpId, credentials && { credentials }).forDevice(binding, signal);
}

export async function evaluateLocalPasskey(
  vault: VaultSession,
  binding: WrappingContext,
  rpId: string,
  { signal, view, credentials }: { signal: AbortSignal; view: Window | null; credentials?: CredentialsContainer },
) {
  const browser = requireVaultView(view, binding.origin);
  const lifetime = vault.localUnlockLifetime(binding.ownerId);
  const cancellation = AbortSignal.any([signal, lifetime, vault.cancellation()]);
  const method = browserPrfUnlock(browser, rpId, {
    ...(credentials && { credentials }),
    onCancel: () => vault.lockExplicitly(false),
  });
  let peers: WrappingContext[] = [];
  const channel = vaultLockChannel(binding.ownerId, () => vault.lockExplicitly(false));
  const { unlock, other } = await method
    .forLocalDevice(binding, cancellation, async () => {
      if (!useSinglePrf(browser, binding)) {
        const discovered = await vault.localPasskeyPeers(binding).catch(() => []);

        peers = discovered;
      }

      return peers[0]?.use;
    })
    .catch((error: unknown) => {
      if (peers.length && error instanceof VaultError && error.code === 'unsupported-prf') {
        retrySinglePrf(browser, binding);

        throw new LocalCombinedPrfUnavailable();
      }

      throw error;
    })
    .finally(() => channel?.close());
  const use = peers[0]?.use;
  const keys: CombinedEvaluation['keys'] = {};
  let retained = false;

  try {
    if (use && other) {
      const key = await browser.crypto.subtle
        .importKey('raw', other, 'HKDF', false, ['deriveKey'])
        .catch(() => undefined);

      keys[use] = key;
    }
  } finally {
    other?.fill(0);
  }

  const expiresAt = Date.now() + prfLifetime;
  const discard = () => {
    if (use) {
      delete keys[use];
    }
  };

  return {
    unlock,
    retain: (source: WrappingContext) => {
      if (!use || cancellation.aborted || !vault.canResume(source)) {
        return;
      }

      retainCombinedPrf(
        browser,
        binding.ownerId,
        binding.methodId,
        {
          keys,
          expiresAt,
          personalUnavailable: use === 'personal' && !keys.personal,
          householdUnavailable: use === 'household' && !keys.household,
          discard,
          bindings: peers,
          source,
        },
        lifetime,
      );

      retained = true;
      vault.followWaitingPrf(source);
    },
    cancel: () => {
      unlock.cancel();

      if (!retained) {
        discard();
      }
    },
  };
}

function vaultOriginMatches(view: Window | null, origin: string): view is Window {
  return Boolean(view?.isSecureContext && view.location.origin === origin);
}

export function requireVaultView(view: Window | null, origin: string): Window {
  if (!vaultOriginMatches(view, origin)) {
    throw new VaultError('unavailable');
  }

  return view;
}
