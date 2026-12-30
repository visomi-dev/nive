import { base64URLStringToBuffer, bufferToBase64URLString } from '@simplewebauthn/browser';
import type { VaultPasskeyUse } from '@visomi-stack/shared-db';
import { takeVaultPrfResults, vaultPrfInputs, type VaultPrfUses } from '@visomi-stack/web-frontend-db';

const encode = bufferToBase64URLString;

function credential(value: Credential | null): PublicKeyCredential {
  if (value?.type !== 'public-key') {
    throw new DOMException('No passkey selected', 'NotAllowedError');
  }

  return value as PublicKeyCredential;
}

function requireVault(view: Window, rpId?: string): void {
  if (!view.isSecureContext || view.top !== view || rpId !== view.location.hostname || !view.navigator.credentials) {
    throw new Error('passkey_unavailable');
  }
}

export async function createCombinedCredential(
  view: Window,
  options: PublicKeyCredentialCreationOptionsJSON,
  signal: AbortSignal,
  uses?: VaultPrfUses,
) {
  requireVault(view, options.rp.id);
  const { rp, pubKeyCredParams, timeout, excludeCredentials, challenge, user } = options;
  const created = await view.navigator.credentials.create({
    signal,
    publicKey: {
      rp,
      pubKeyCredParams: pubKeyCredParams.map(({ alg }) => ({ type: 'public-key', alg })),
      timeout,
      attestation: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      challenge: base64URLStringToBuffer(challenge),
      user: { ...user, id: base64URLStringToBuffer(user.id) },
      excludeCredentials: excludeCredentials?.map(({ id }) => ({
        type: 'public-key',
        id: base64URLStringToBuffer(id),
      })),
      extensions: { prf: uses ? { eval: vaultPrfInputs(uses) } : {} },
    },
  });
  const key = credential(created);

  const extensions = key.getClientExtensionResults();
  const enabled = extensions.prf?.enabled === true;
  const outputs = takeVaultPrfResults(extensions, uses);

  const registered = await importOutputs(view, outputs, uses, signal, () => registrationFields(key));

  return { ...registered, enabled };
}

export async function getCombinedCredential(
  view: Window,
  options: PublicKeyCredentialRequestOptionsJSON,
  signal: AbortSignal,
  uses?: VaultPrfUses,
  { only, accepted }: { only?: string; accepted?: () => void } = {},
) {
  requireVault(view, options.rpId);

  const { challenge, rpId, timeout } = options;
  const ids = options.allowCredentials?.map(({ id }) => id) ?? [];

  if (!ids.length && only) {
    ids.push(only);
  }

  const returned = await view.navigator.credentials.get({
    signal,
    mediation: 'required',
    publicKey: {
      challenge: base64URLStringToBuffer(challenge),
      rpId,
      timeout,
      userVerification: 'required',
      ...(ids.length && {
        allowCredentials: ids.map((id) => ({ id: base64URLStringToBuffer(id), type: 'public-key' })),
      }),
      ...(uses && { extensions: { prf: { eval: vaultPrfInputs(uses) } } }),
    },
  });
  const key = credential(returned);

  signal.throwIfAborted();
  accepted?.();
  const outputs = takeVaultPrfResults(key.getClientExtensionResults(), uses);

  return importOutputs(view, outputs, uses, signal, () => {
    if (only && key.id !== only) {
      throw new DOMException('Unexpected passkey', 'NotAllowedError');
    }

    return assertionFields(key);
  });
}

export function registrationFields(key: PublicKeyCredential) {
  const response = key.response as AuthenticatorAttestationResponse;

  return {
    id: key.id,
    rawId: encode(key.rawId),
    type: 'public-key' as const,
    response: {
      clientDataJSON: encode(response.clientDataJSON),
      attestationObject: encode(response.attestationObject),
      transports: response.getTransports?.(),
    },
  };
}

export function assertionFields(key: PublicKeyCredential) {
  const response = key.response as AuthenticatorAssertionResponse;

  return {
    id: key.id,
    rawId: encode(key.rawId),
    type: 'public-key' as const,
    response: {
      clientDataJSON: encode(response.clientDataJSON),
      authenticatorData: encode(response.authenticatorData),
      signature: encode(response.signature),
      ...(response.userHandle?.byteLength && { userHandle: encode(response.userHandle) }),
    },
  };
}

export const prfLifetime = 5 * 60_000;

export type CombinedEvaluation = {
  expiresAt: number;
  personalUnavailable: boolean;
  householdUnavailable: boolean;
  keys: Partial<Record<VaultPasskeyUse, CryptoKey>>;
  discard: () => void;
  stopExpiry?: () => void;
};

async function importOutputs<T>(
  view: Window,
  outputs: ReturnType<typeof takeVaultPrfResults>,
  uses: VaultPrfUses | undefined,
  signal: AbortSignal,
  serialize: () => T,
): Promise<{ response: T; evaluation: CombinedEvaluation }> {
  const keys: CombinedEvaluation['keys'] = {};
  const discard = () => {
    delete keys.personal;
    delete keys.household;
    view.clearTimeout(timer);
  };
  const timer = view.setTimeout(discard, prfLifetime);
  const evaluation: CombinedEvaluation = {
    expiresAt: Date.now() + prfLifetime,
    personalUnavailable: false,
    householdUnavailable: false,
    keys,
    discard,
    stopExpiry: () => view.clearTimeout(timer),
  };

  try {
    signal.throwIfAborted();
    const response = serialize();

    await Promise.all(
      (['personal', 'household'] as const).map(async (use) => {
        const output = outputs[use];

        if (output) {
          try {
            const key = await view.crypto.subtle.importKey('raw', output, 'HKDF', false, ['deriveKey']);

            if (Date.now() < evaluation.expiresAt) {
              keys[use] = key;
            }
          } catch {
            // An unavailable key for either use leaves the other use intact.
          } finally {
            output.fill(0);
          }
        }
      }),
    );

    signal.throwIfAborted();
    evaluation.personalUnavailable = Boolean(uses?.includes('personal') && !evaluation.keys.personal);
    evaluation.householdUnavailable = Boolean(uses?.[1] && !evaluation.keys.personal && !evaluation.keys.household);

    return { response, evaluation };
  } catch (error) {
    discard();

    throw error;
  } finally {
    outputs.personal?.fill(0);
    outputs.household?.fill(0);
  }
}
