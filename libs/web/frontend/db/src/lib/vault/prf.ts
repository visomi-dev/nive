import { z } from 'zod';
import {
  VaultError,
  wrappingAad,
  wrappingContextSchema,
  type VaultUnlock,
  type VaultPasskeyUse,
  type WrappingContext,
} from '@visomi-stack/shared-db';

import { decodeBytes, encodeBytes } from '../crypto/cipher';

import { deviceCustodyContext } from './device-custody';
import { takeVaultPrfResults, vaultPrfInputs, type VaultPrfUses } from './prf-results';

export function requirePrfOrigin(origin: string, rpId: string): void {
  let url: URL;

  try {
    url = new URL(origin);
  } catch {
    throw new VaultError('origin-mismatch');
  }

  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.hostname.endsWith('.localhost');

  if (
    url.origin !== origin ||
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    !(url.hostname === rpId || url.hostname.endsWith(`.${rpId}`))
  ) {
    throw new VaultError('origin-mismatch');
  }
}

function assertionChallenge(crypto: Crypto, challenge?: string): Uint8Array<ArrayBuffer> {
  return challenge
    ? decodeBytes(challenge, Math.floor((challenge.length * 6) / 8))
    : crypto.getRandomValues(new Uint8Array(32));
}

function registeredBinding(context: WrappingContext, origin: string) {
  const binding = wrappingContextSchema.safeParse(context);

  if (!binding.success || binding.data.origin !== origin) {
    throw new VaultError('origin-mismatch');
  }

  if (binding.data.method !== 'passkey-prf' || !binding.data.use) {
    throw new VaultError('unsupported-prf');
  }

  return { ...binding.data, use: binding.data.use };
}

function requirePrfSupport(
  credentials: CredentialsContainer | undefined,
  crypto: Crypto,
): asserts credentials is CredentialsContainer {
  if (!credentials?.get || !crypto?.subtle) {
    throw new VaultError('unsupported-prf');
  }
}

function prfRequest(
  challenge: Uint8Array<ArrayBuffer>,
  rpId: string,
  signal: AbortSignal,
  uses: VaultPrfUses,
  configured: readonly WrappingContext[] | undefined,
): CredentialRequestOptions {
  signal.throwIfAborted();

  return {
    mediation: 'required',
    signal,
    publicKey: {
      challenge,
      rpId,
      userVerification: 'required',
      timeout: 60_000,
      ...(configured && {
        allowCredentials: configured.map(({ methodId }) => ({
          type: 'public-key',
          id: decodeBytes(methodId, Math.floor((methodId.length * 6) / 8)),
        })),
      }),
      extensions: { prf: { eval: vaultPrfInputs(uses) } },
    },
  };
}

async function verifyPrfAssertion(
  assertion: PublicKeyCredential,
  response: AuthenticatorAssertionResponse,
  {
    origin,
    rpId,
    challenge,
    crypto,
    encoder,
  }: {
    origin: string;
    rpId: string;
    challenge: Uint8Array<ArrayBuffer>;
    crypto: Crypto;
    encoder: TextEncoder;
  },
): Promise<void> {
  const schema = z.object({
    type: z.literal('webauthn.get'),
    challenge: z.literal(encodeBytes(challenge)),
    origin: z.literal(origin),
    crossOrigin: z.literal(false).optional(),
  });
  const clientData: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.clientDataJSON));
  const authData = new Uint8Array(response.authenticatorData);
  const expectedRpId = await crypto.subtle.digest('SHA-256', encoder.encode(rpId));

  if (
    !schema.safeParse(clientData).success ||
    !assertion.id ||
    assertion.id !== encodeBytes(new Uint8Array(assertion.rawId)) ||
    authData.length < 37 ||
    encodeBytes(authData.subarray(0, 32)) !== encodeBytes(new Uint8Array(expectedRpId)) ||
    (authData[32] & 5) !== 5
  ) {
    throw new VaultError('origin-mismatch');
  }
}

/** PRF output stays local. Callers can verify a challenge-bound assertion without sending extension data. */
export class PrfUnlock implements VaultUnlock {
  private pending: AbortController | undefined;

  constructor(
    private readonly environment: {
      origin: string;
      rpId: string;
      credentials: CredentialsContainer | undefined;
      crypto: Crypto;
      cancellation?: AbortSignal;
      requireOfflineOwner?: boolean;
      onCancel?: () => void;
      verification?: (signal: AbortSignal) => Promise<
        | {
            challenge: string;
            verify: (credential: PublicKeyCredential) => Promise<void>;
          }
        | undefined
      >;
      beforeAssertion?: (signal: AbortSignal, continuation: boolean) => void | Promise<void>;
    },
  ) {}

  async secret(context: WrappingContext): Promise<Uint8Array> {
    const result = await this.assertion({ contexts: [context] });

    return result.secret;
  }

  /** One output serves both wrappers, each with its own authenticated context. */
  async forDevice(context: WrappingContext, signal: AbortSignal): Promise<VaultUnlock> {
    const { binding, secret } = await this.assertion({ contexts: [context], cancellation: signal });

    try {
      signal.throwIfAborted();

      return this.deviceSecrets(binding!, secret, signal);
    } catch (error) {
      secret.fill(0);

      throw error;
    }
  }

  async forLocalDevice(
    context: WrappingContext,
    signal: AbortSignal,
    otherUse: () => Promise<VaultPasskeyUse | undefined>,
  ) {
    const result = await this.assertion({ contexts: [context], cancellation: signal, otherUse });

    return { unlock: this.deviceSecrets(result.binding!, result.secret, signal), other: result.other };
  }

  /** The caller supplies only the authenticated account's registered WebAuthn credential IDs. */
  async forRegisteredDevice(
    context: Omit<WrappingContext, 'methodId'>,
    credentialIds: readonly string[],
    signal: AbortSignal,
    consumeResource?: (binding: WrappingContext, secret: Uint8Array) => Promise<void>,
  ): Promise<{ binding: WrappingContext; unlock: VaultUnlock }> {
    if (!credentialIds.length) {
      throw new VaultError('passkey-not-registered');
    }

    const { binding, secret } = await this.assertion({
      contexts: credentialIds.map((methodId) => ({ ...context, methodId })),
      registered: true,
      cancellation: signal,
    });

    try {
      if (consumeResource) {
        const resource = Uint8Array.from(secret);

        try {
          await consumeResource(binding!, resource);
        } finally {
          resource.fill(0);
        }
      }

      signal.throwIfAborted();

      return { binding: binding!, unlock: this.deviceSecrets(binding!, secret, signal, !consumeResource) };
    } catch (error) {
      secret.fill(0);

      throw error;
    }
  }

  /** Select an existing PRF-capable credential without registering one in the sign-in picker. */
  async discover(use: VaultPasskeyUse, signal: AbortSignal): Promise<string> {
    const result = await this.assertion({ use, cancellation: signal });

    result.secret.fill(0);

    return result.credentialId;
  }

  cancel(): void {
    this.pending?.abort();
    this.pending = undefined;
  }

  private deviceSecrets(
    context: WrappingContext,
    output: Uint8Array,
    signal: AbortSignal,
    includeResource = true,
  ): VaultUnlock {
    const usable = new Set([
      ...(includeResource ? [wrappingAad(context)] : []),
      wrappingAad(deviceCustodyContext(context)),
    ]);
    const clear = () => {
      output.fill(0);
      usable.clear();
      signal.removeEventListener('abort', clear);
    };

    if (signal.aborted) {
      clear();
    } else {
      signal.addEventListener('abort', clear, { once: true });
    }

    return {
      secret: async (binding) => {
        if (signal.aborted || !usable.delete(wrappingAad(binding))) {
          throw new VaultError('stale-operation');
        }

        const secret = Uint8Array.from(output);

        if (!usable.size) {
          clear();
        }

        return secret;
      },
      cancel: clear,
    };
  }

  private requireCurrentAssertion(signal: AbortSignal, controller: AbortController): void {
    if (signal.aborted || this.pending !== controller) {
      throw new VaultError('cancelled');
    }
  }

  private assertionBinding(
    credentialId: string,
    { userHandle }: AuthenticatorAssertionResponse,
    bindings: readonly WrappingContext[] | undefined,
    registered: boolean | undefined,
    online: boolean,
  ) {
    requireAllowedCredential(credentialId, bindings, registered);
    const binding = bindings?.find(({ methodId }) => methodId === credentialId);

    if (!online && this.environment.requireOfflineOwner && binding) {
      const handle = userHandle && new TextDecoder().decode(userHandle);

      if (handle !== binding.ownerId) {
        throw new VaultError('origin-mismatch');
      }
    }

    return binding;
  }

  private async prompt({
    use,
    otherUse,
    credentials,
    bindings,
    signal,
  }: {
    use: VaultPasskeyUse;
    otherUse?: () => Promise<VaultPasskeyUse | undefined>;
    credentials: CredentialsContainer;
    bindings?: readonly WrappingContext[];
    signal: AbortSignal;
  }) {
    const { rpId, crypto } = this.environment;
    const [verification, other] = await Promise.all([this.environment.verification?.(signal), otherUse?.()]);
    const uses: VaultPrfUses = other && other !== use ? [use, other] : [use];
    const challenge = assertionChallenge(crypto, verification?.challenge);

    await this.environment.beforeAssertion?.(signal, false);

    const credential = await credentials
      .get(prfRequest(challenge, rpId, signal, uses, bindings))
      .catch((error: unknown) => {
        // Browsers can report a timeout as a cancellation. Clear retained keys if the browser ended the prompt.
        if (!signal.aborted && browserCancelled(error)) {
          this.environment.onCancel?.();
        }

        throw error;
      });

    return { assertion: publicKeyAssertion(credential), uses, verification, challenge };
  }

  private async assertion(
    request: (
      | { contexts: readonly WrappingContext[]; registered?: boolean; use?: never }
      | { contexts?: never; registered?: never; use: VaultPasskeyUse }
    ) & { cancellation?: AbortSignal; otherUse?: () => Promise<VaultPasskeyUse | undefined> },
  ) {
    this.cancel();
    const { origin, rpId, credentials, crypto } = this.environment;

    requirePrfOrigin(origin, rpId);

    const bindings = request.contexts?.map((context) => registeredBinding(context, origin));
    const use = bindings?.[0]?.use ?? request.use;

    if (!use) {
      throw new VaultError('unsupported-prf');
    }

    requirePrfSupport(credentials, crypto);
    const controller = new AbortController();
    const signal = AbortSignal.any(
      [controller.signal, request.cancellation, this.environment.cancellation].filter((value): value is AbortSignal =>
        Boolean(value),
      ),
    );

    this.pending = controller;
    let outputs: ReturnType<typeof takeVaultPrfResults> = {};

    try {
      const { assertion, uses, verification, challenge } = await this.prompt({
        use,
        otherUse: request.otherUse,
        credentials,
        bindings,
        signal,
      });
      const encoder = new TextEncoder();
      const response = assertion.response as AuthenticatorAssertionResponse;

      outputs = takeVaultPrfResults(assertion.getClientExtensionResults(), uses);
      this.requireCurrentAssertion(signal, controller);

      await verifyPrfAssertion(assertion, response, { origin, rpId, challenge, crypto, encoder });

      this.requireCurrentAssertion(signal, controller);
      const binding = this.assertionBinding(
        assertion.id,
        response,
        bindings,
        request.registered,
        Boolean(verification),
      );

      const secret = outputs[use];

      if (!secret) {
        throw new VaultError('unsupported-prf');
      }

      await verification?.verify(assertion);

      this.requireCurrentAssertion(signal, controller);
      const other = uses[1] && outputs[uses[1]];

      outputs = {};

      return { credentialId: assertion.id, binding, secret, other };
    } catch (error) {
      throw prfFailure(error, signal);
    } finally {
      outputs.personal?.fill(0);
      outputs.household?.fill(0);

      if (this.pending === controller) {
        this.pending = undefined;
      }
    }
  }
}

function publicKeyAssertion(credential: Credential | null): PublicKeyCredential {
  if (credential?.type !== 'public-key') {
    throw new VaultError('unavailable');
  }

  return credential as PublicKeyCredential;
}

function requireAllowedCredential(
  id: string,
  configured: readonly WrappingContext[] | undefined,
  registered?: boolean,
): void {
  if (configured?.every(({ methodId }) => id !== methodId)) {
    throw new VaultError(registered ? 'passkey-not-registered' : 'origin-mismatch');
  }
}

function browserCancelled(error: unknown): boolean {
  return error instanceof DOMException && ['AbortError', 'NotAllowedError'].includes(error.name);
}

function prfFailure(error: unknown, signal: AbortSignal): VaultError {
  if (signal.aborted) {
    return new VaultError('cancelled');
  }

  if (error instanceof VaultError) {
    return error;
  }

  return new VaultError(browserCancelled(error) ? 'cancelled' : 'unavailable');
}
