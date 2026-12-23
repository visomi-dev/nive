import { base64URLStringToBuffer, bufferToBase64URLString } from '@simplewebauthn/browser';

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
  first: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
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
      extensions: { prf: { eval: { first } } },
    },
  });
  const key = credential(created);

  return { response: registrationFields(key), secret: takePrfResult(key) };
}

export async function getCombinedCredential(
  view: Window,
  options: PublicKeyCredentialRequestOptionsJSON,
  signal: AbortSignal,
  requests: Record<string, AuthenticationExtensionsPRFValues>,
  only?: string,
) {
  requireVault(view, options.rpId);

  const { challenge, rpId, timeout } = options;
  const inputs = Object.keys(requests);
  const ids = only ? [only] : inputs;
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
      ...(inputs.length && { extensions: { prf: { evalByCredential: requests } } }),
    },
  });
  const key = credential(returned);
  const secret = takePrfResult(key);

  if (only && key.id !== only) {
    secret?.fill(0);

    throw new DOMException('Unexpected passkey', 'NotAllowedError');
  }

  return { response: assertionFields(key), secret };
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

function bytes(value?: BufferSource): Uint8Array | undefined {
  if (value) {
    return ArrayBuffer.isView(value)
      ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      : new Uint8Array(value);
  }

  return undefined;
}

export function takePrfResult(key: PublicKeyCredential): Uint8Array | undefined {
  const results = key.getClientExtensionResults().prf?.results;
  const first = bytes(results?.first);
  const second = bytes(results?.second);

  try {
    return first?.byteLength === 32 ? Uint8Array.from(first) : undefined;
  } finally {
    first?.fill(0);
    second?.fill(0);
  }
}
