import {
  bufferToBase64URLString,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  WebAuthnError,
} from '@simplewebauthn/browser';
import { VaultError } from '@visomi-stack/shared-db';
import type { AuthHttp } from '@nive/web-angular/auth/shared/http';

import { combinedInput, saveCombinedInput } from '../passkey/combined-prf';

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

export async function enrollVaultPasskey(view: Window, signal: AbortSignal): Promise<string> {
  const data = await vaultRequest(view, '/registration/options', {}, signal);
  const options = data as {
    challengeId: string;
    options: PublicKeyCredentialCreationOptionsJSON;
  };
  const rpId = options.options.rp.id;

  if (rpId !== view.location.hostname) {
    throw new VaultError('origin-mismatch');
  }

  const response = await startRegistration({ optionsJSON: options.options }).catch((error: unknown) => {
    const cause = error instanceof WebAuthnError ? error.cause : undefined;
    const aborted = error instanceof WebAuthnError && error.code === 'ERROR_CEREMONY_ABORTED';
    const dismissed = cause instanceof DOMException && cause.name === 'NotAllowedError';

    if (aborted || dismissed) {
      throw new VaultError('cancelled');
    }

    throw error;
  });

  signal.throwIfAborted();

  if (response.clientExtensionResults.prf?.enabled !== true) {
    throw new VaultError('unsupported-prf');
  }

  // PRF output is key material and is never serialized to the server.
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
}

export function verifyVaultPasskey(view: Window) {
  return async (signal: AbortSignal) => {
    if (!view.navigator.onLine) {
      return undefined;
    }

    let options: {
      challengeId: string;
      options: { challenge: string; rpId: string };
      combinedCredentialIds?: string[];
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

    // A freshly paired browser needs its own input before it wraps custody with a combined passkey.
    for (const id of options.combinedCredentialIds ?? []) {
      if (combinedInput(view, id)) {
        continue;
      }

      const input = view.crypto.getRandomValues(new Uint8Array(32));

      if (!saveCombinedInput(view, id, input)) {
        throw new VaultError('unsupported-prf');
      }
    }

    return {
      challenge: options.options.challenge,
      verify: async (key: PublicKeyCredential) => {
        const assertion = key.response as AuthenticatorAssertionResponse;

        await vaultRequest(
          view,
          '/authentication/verify',
          {
            challengeId: options.challengeId,
            response: {
              id: key.id,
              rawId: bufferToBase64URLString(key.rawId),
              type: key.type,
              clientExtensionResults: {},
              response: {
                clientDataJSON: bufferToBase64URLString(assertion.clientDataJSON),
                authenticatorData: bufferToBase64URLString(assertion.authenticatorData),
                signature: bufferToBase64URLString(assertion.signature),
                ...(assertion.userHandle && { userHandle: bufferToBase64URLString(assertion.userHandle) }),
              },
            },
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

  if (!response.ok) {
    throw new VaultError('passkey-not-registered');
  }

  return path.endsWith('/options') ? response.json() : undefined;
}
