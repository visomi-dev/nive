import { VaultError } from '@visomi-stack/shared-db';
import type { AuthHttp } from '@nive/web-angular/auth/shared/http';

import { assertionFields, createCombinedCredential } from '../passkey/combined-webauthn';
import { VaultUnlockPaused, retryAfter } from '../db/vault-retry';

const endpoint = '/api/vault/unlock-passkeys';

export function listVaultPasskeyIds(http: AuthHttp, signal: AbortSignal): Promise<{ credentialIds: string[] }> {
  return http.request('GET', '/passkeys/vault-credentials', undefined, signal);
}

export async function ensureVaultPasskeys(
  view: Window,
  auth: AuthHttp,
  signal: AbortSignal,
  known?: readonly string[],
) {
  if (known?.length) {
    return known;
  }

  const { credentialIds } = await listVaultPasskeyIds(auth, signal);

  if (credentialIds.length) {
    return credentialIds;
  }

  const registered = await enrollVaultPasskey(view, signal);

  return [registered];
}

export async function vaultPasskeyDirectory(view: Window, signal: AbortSignal) {
  const lookup = await view.fetch(endpoint, { signal, cache: 'no-store' });

  if (!lookup.ok) {
    throw new VaultError('passkey-not-registered');
  }

  const { credentials }: { credentials: { credentialId: string; combined?: true }[] } = await lookup.json();

  return credentials;
}

export async function enrollVaultPasskey(view: Window, signal: AbortSignal): Promise<string> {
  const registered = await vaultPasskeyDirectory(view, signal);

  if (registered.length) {
    throw new VaultError('passkey-not-registered');
  }

  const data = await vaultRequest(view, '/registration/options', {}, signal);
  const options = data as {
    challengeId: string;
    options: PublicKeyCredentialCreationOptionsJSON;
  };

  if (options.options.rp.id !== view.location.hostname) {
    throw new VaultError('origin-mismatch');
  }

  try {
    const { enabled, response } = await createCombinedCredential(view, options.options, signal);

    if (!enabled) {
      throw new VaultError('unsupported-prf');
    }

    await vaultRequest(
      view,
      '/registration/verify',
      {
        challengeId: options.challengeId,
        response: { ...response, clientExtensionResults: {} },
      },
      signal,
    );

    return response.id;
  } catch (error) {
    if (signal.aborted || (error instanceof DOMException && ['AbortError', 'NotAllowedError'].includes(error.name))) {
      throw new VaultError('cancelled');
    }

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
            response: { ...assertionFields(key), clientExtensionResults: {} },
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
