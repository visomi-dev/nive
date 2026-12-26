import type { VaultPrfUses } from '@visomi-stack/web-frontend-db';
import { VaultError } from '@visomi-stack/shared-db';
import type { AuthHttp } from '@nive/web-angular/auth/shared/http';

import { assertionFields, getCombinedCredential } from '../passkey/combined-webauthn';
import { VaultUnlockPaused, retryAfter } from '../db/vault-retry';

const endpoint = '/api/vault/unlock-passkeys';

export function listVaultPasskeyIds(http: AuthHttp, signal: AbortSignal): Promise<{ credentialIds: string[] }> {
  return http.request('GET', '/passkeys/vault-credentials', undefined, signal);
}

export async function vaultPasskeyDirectory(view: Window, signal: AbortSignal) {
  const lookup = await view.fetch(endpoint, { signal, cache: 'no-store' });

  if (!lookup.ok) {
    throw new VaultError('passkey-not-registered');
  }

  const { credentials }: { credentials: { credentialId: string; combined?: true }[] } = await lookup.json();

  return credentials;
}

export async function evaluateVaultPasskey(
  view: Window,
  credentialId: string,
  uses: VaultPrfUses,
  signal: AbortSignal,
  gesture: (signal: AbortSignal) => void | Promise<void>,
) {
  const data = await vaultRequest(view, '/authentication/options', {}, signal);
  const { challengeId, options } = data as {
    challengeId: string;
    options: PublicKeyCredentialRequestOptionsJSON;
  };

  await gesture(signal);

  const result = await getCombinedCredential(
    view,
    { ...options, allowCredentials: [] },
    signal,
    uses,
    credentialId,
  ).catch((error: unknown) => {
    if (error instanceof DOMException && ['AbortError', 'NotAllowedError'].includes(error.name)) {
      throw new VaultError('cancelled');
    }

    throw error;
  });

  try {
    await vaultRequest(view, '/authentication/verify', { challengeId, response: result.response }, signal);

    signal.throwIfAborted();

    return result.evaluation;
  } catch (error) {
    result.evaluation.discard();

    throw error;
  }
}

export function verifyVaultPasskey(view: Window) {
  return async (signal: AbortSignal) => {
    if (!view.navigator.onLine) {
      return undefined;
    }

    let options: {
      challengeId: string;
      options: { challenge: string; rpId: string };
    };

    try {
      const data = await vaultRequest(view, '/authentication/options', {}, signal);

      options = data as typeof options;
    } catch (error) {
      if (error instanceof TypeError && !signal.aborted) {
        // A disconnected, previously enrolled device can still open its local ciphertext.
        return undefined;
      }

      throw error;
    }

    if (options.options.rpId !== view.location.hostname) {
      throw new VaultError('origin-mismatch');
    }

    return {
      challenge: options.options.challenge,
      verify: async (key: PublicKeyCredential) => {
        await vaultRequest(
          view,
          '/authentication/verify',
          {
            challengeId: options.challengeId,
            response: assertionFields(key),
          },
          signal,
        );
      },
    };
  };
}

async function vaultRequest(view: Window, path: string, body: object, signal: AbortSignal): Promise<unknown> {
  const session = await view.fetch('/api/auth/session', { signal, cache: 'no-store' });

  if (!session.ok) {
    throw new VaultError('unavailable');
  }

  const data: { csrfToken: string } = await session.json();
  const { csrfToken } = data;
  const response = await view.fetch(endpoint + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
    body: JSON.stringify(body),
    signal,
  });

  if (response.status === 429 && path.startsWith('/authentication/')) {
    throw new VaultUnlockPaused(Date.now() + retryAfter(response));
  }

  if (!response.ok) {
    throw new VaultError('passkey-not-registered');
  }

  return path.endsWith('/options') ? response.json() : undefined;
}
