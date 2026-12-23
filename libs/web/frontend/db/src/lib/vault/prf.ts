import { z } from 'zod';
import {
  VaultError,
  wrappingAad,
  wrappingContextSchema,
  type VaultUnlock,
  type WrappingContext,
} from '@visomi-stack/shared-db';

import { decodeBytes, encodeBytes } from '../crypto/cipher';

import { deviceCustodyContext } from './device-custody';

function bytes(value?: BufferSource): Uint8Array | undefined {
  if (!value) {
    return undefined;
  }

  return value instanceof ArrayBuffer
    ? new Uint8Array(value)
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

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

function registeredBinding(context: WrappingContext, origin: string): WrappingContext {
  const binding = wrappingContextSchema.safeParse(context);

  if (!binding.success || binding.data.origin !== origin) {
    throw new VaultError('origin-mismatch');
  }

  if (binding.data.method !== 'passkey-prf') {
    throw new VaultError('unsupported-prf');
  }

  return binding.data;
}

function requirePrfSupport(
  credentials: CredentialsContainer | undefined,
  crypto: Crypto,
): asserts credentials is CredentialsContainer {
  if (!credentials?.get || !crypto?.subtle) {
    throw new VaultError('unsupported-prf');
  }
}

async function prfEvaluations(
  crypto: Crypto,
  encoder: TextEncoder,
  configured: readonly WrappingContext[] | undefined,
  device?: boolean,
  combinedInput?: BufferSource,
) {
  const salt = (context: WrappingContext) =>
    crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(['visomi.prf', 1, wrappingAad(context)])));
  const evaluations = await Promise.all(
    (configured ?? []).map(async (context) => {
      if (context.prfInput === 'combined-v1' && combinedInput) {
        return [context.methodId, { first: combinedInput }] as const;
      }

      const [first, secondAssertion] = await Promise.all([
        salt(context),
        device ? salt(deviceCustodyContext(context)) : undefined,
      ]);

      return [context.methodId, { first, ...(secondAssertion && { second: secondAssertion }) }] as const;
    }),
  );

  return evaluations.length > 1
    ? { evalByCredential: Object.fromEntries(evaluations) }
    : { eval: evaluations[0]?.[1] ?? { first: crypto.getRandomValues(new Uint8Array(32)) } };
}

function prfRequest(
  challenge: Uint8Array<ArrayBuffer>,
  rpId: string,
  signal: AbortSignal,
  prfInput: Awaited<ReturnType<typeof prfEvaluations>>,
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
      extensions: { prf: prfInput },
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

function requirePrfResult(prf: Uint8Array | undefined, second: Uint8Array | undefined): asserts prf is Uint8Array {
  if (!prf) {
    throw new VaultError('unsupported-prf');
  }

  if (prf.byteLength !== 32 || (second && second.byteLength !== 32)) {
    throw new VaultError('unavailable');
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
      combinedInput?: BufferSource;
      verification?: (signal: AbortSignal) => Promise<
        | {
            challenge: string;
            combinedCredentialIds?: readonly string[];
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

  /** Evaluate both existing wrapping salts in one user-verified assertion for this credential. */
  async forDevice(context: WrappingContext, signal: AbortSignal): Promise<VaultUnlock> {
    const result = await this.assertion({ contexts: [context], device: true, cancellation: signal });

    return this.deviceSecrets(context, result, signal);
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

    const result = await this.assertion({
      contexts: credentialIds.map((methodId) => ({ ...context, methodId })),
      device: true,
      registered: true,
      enrollment: true,
      cancellation: signal,
    });
    const binding = result.binding!;

    try {
      if (consumeResource) {
        await consumeResource(binding, result.secret);

        result.secret.fill(0);
      }

      // Require both outputs before setup persists either wrapper. A canceled second prompt leaves no binding.
      if (!result.second) {
        const device = await this.assertion({
          contexts: [deviceCustodyContext(binding)],
          registered: true,
          cancellation: signal,
          continuation: true,
        });

        result.second = device.secret;
      }

      return {
        binding,
        unlock: this.deviceSecrets(binding, { ...result, secret: consumeResource ? undefined : result.secret }, signal),
      };
    } catch (error) {
      result.secret.fill(0);
      result.second?.fill(0);

      throw error;
    }
  }

  /** Select an existing PRF-capable credential without registering one in the sign-in picker. */
  async discover(signal: AbortSignal): Promise<string> {
    const result = await this.assertion({ cancellation: signal });

    result.secret.fill(0);

    return result.credentialId;
  }

  cancel(): void {
    this.pending?.abort();
    this.pending = undefined;
  }

  private deviceSecrets(
    context: WrappingContext,
    result: { secret: Uint8Array | undefined; second: Uint8Array | undefined },
    signal: AbortSignal,
  ): VaultUnlock {
    const device = deviceCustodyContext(context);
    const secrets = new Map([
      ...(result.secret ? [[wrappingAad(context), result.secret] as const] : []),
      [wrappingAad(device), result.second],
    ]);

    const clear = () => {
      for (const secret of secrets.values()) {
        secret?.fill(0);
      }
      secrets.clear();
      signal.removeEventListener('abort', clear);
    };

    if (signal.aborted) {
      clear();
    } else {
      signal.addEventListener('abort', clear, { once: true });
    }

    return {
      secret: async (binding) => {
        const id = wrappingAad(binding);
        const secret = secrets.get(id);

        if (signal.aborted || !secrets.delete(id)) {
          throw new VaultError('stale-operation');
        }

        // Authenticators that return only the first result still verify the device salt separately.
        if (!secret) {
          const assertion = await this.assertion({
            contexts: [binding],
            cancellation: signal,
            continuation: true,
          });

          return assertion.secret;
        }

        return secret;
      },
      cancel: () => {
        this.cancel();
        clear();
      },
    };
  }

  private requireCurrentAssertion(signal: AbortSignal, controller: AbortController): void {
    if (signal.aborted || this.pending !== controller) {
      throw new VaultError('cancelled');
    }
  }

  private async verify(
    key: PublicKeyCredential,
    verification?: { verify: (key: PublicKeyCredential) => Promise<void> },
  ) {
    await verification?.verify(key);
  }

  private deviceResult(binding: WrappingContext | undefined, first: Uint8Array, second?: Uint8Array, device?: boolean) {
    if (device && (second || binding?.prfInput === 'combined-v1')) {
      return Uint8Array.from(second ?? first);
    }

    return undefined;
  }

  private async assertion(request: {
    contexts?: readonly WrappingContext[];
    device?: boolean;
    registered?: boolean;
    enrollment?: boolean;
    cancellation?: AbortSignal;
    continuation?: boolean;
  }) {
    this.cancel();
    const { origin, rpId, credentials, crypto } = this.environment;

    requirePrfOrigin(origin, rpId);

    const bindings = request.contexts?.map((context) => registeredBinding(context, origin));

    requirePrfSupport(credentials, crypto);
    const controller = new AbortController();
    const signal = AbortSignal.any(
      [controller.signal, request.cancellation, this.environment.cancellation].filter((value): value is AbortSignal =>
        Boolean(value),
      ),
    );

    this.pending = controller;
    let prf: Uint8Array | undefined;
    let second: Uint8Array | undefined;

    try {
      const verification = await this.environment.verification?.(signal);
      const challenge = assertionChallenge(crypto, verification?.challenge);
      const encoder = new TextEncoder();
      const configured = bindings?.map((binding): WrappingContext =>
        request.enrollment &&
        verification?.combinedCredentialIds?.includes(binding.methodId) &&
        this.environment.combinedInput
          ? { ...binding, prfInput: 'combined-v1' }
          : binding,
      );
      const prfInput = await prfEvaluations(
        crypto,
        encoder,
        configured,
        request.device,
        this.environment.combinedInput,
      );

      const gesture = this.environment.beforeAssertion?.(signal, request.continuation === true);

      if (gesture) {
        await gesture;
      }

      const credential = await credentials.get(prfRequest(challenge, rpId, signal, prfInput, configured));

      const assertion = publicKeyAssertion(credential);
      const response = assertion.response as AuthenticatorAssertionResponse;
      const results = assertion.getClientExtensionResults().prf?.results;

      prf = bytes(results?.first);
      second = bytes(results?.second);
      this.requireCurrentAssertion(signal, controller);

      await verifyPrfAssertion(assertion, response, { origin, rpId, challenge, crypto, encoder });

      this.requireCurrentAssertion(signal, controller);

      requireAllowedCredential(assertion.id, configured, request.registered);

      requirePrfResult(prf, second);

      await this.verify(assertion, verification);

      this.requireCurrentAssertion(signal, controller);

      const binding = configured?.find(({ methodId }) => methodId === assertion.id);

      return {
        credentialId: assertion.id,
        binding,
        secret: Uint8Array.from(prf),
        second: this.deviceResult(binding, prf, second, request.device),
      };
    } catch (error) {
      throw prfFailure(error, signal);
    } finally {
      prf?.fill(0);
      second?.fill(0);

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

function prfFailure(error: unknown, signal: AbortSignal): VaultError {
  if (signal.aborted) {
    return new VaultError('cancelled');
  }

  if (error instanceof VaultError) {
    return error;
  }

  const cancelled = error instanceof DOMException && ['AbortError', 'NotAllowedError'].includes(error.name);

  return new VaultError(cancelled ? 'cancelled' : 'unavailable');
}
