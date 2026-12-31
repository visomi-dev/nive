import { encodedBytes, protocolIdSchema } from '@visomi-stack/shared-db';

export const version = 1;
export const utf8 = new TextEncoder();
export const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export type Bytes = Uint8Array<ArrayBuffer>;
export type JobContext = Readonly<{ accountId: string; jobId: string }>;

const digestSchema = encodedBytes(32);

export class AssistantJobFormatError extends Error {
  constructor() {
    super('Invalid assistant job data.');
    this.name = 'AssistantJobFormatError';
  }
}

export function requireFormat(condition: unknown): asserts condition {
  if (!condition) {
    throw new AssistantJobFormatError();
  }
}

export async function formatOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    const result = await operation();

    return result;
  } catch {
    throw new AssistantJobFormatError();
  }
}

export function canonicalBytes(tuple: readonly unknown[]): Bytes {
  return utf8.encode(JSON.stringify(tuple));
}

export function jobCoordinates(context: JobContext) {
  return [protocolId(context.accountId), protocolId(context.jobId)] as const;
}

export function protocolId(value: unknown): string {
  const parsed = protocolIdSchema.safeParse(value);

  requireFormat(parsed.success);

  return parsed.data;
}

export function digestText(value: unknown): string {
  const parsed = digestSchema.safeParse(value);

  requireFormat(parsed.success);

  return parsed.data;
}

export function boundedInt(value: unknown, min: number, max = 2_147_483_647): number {
  requireFormat(typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0));
  requireFormat(value >= min && value <= max);

  return value;
}

export function base64url(value: Bytes): string {
  // Only fixed-size binary context fields reach this encoder.
  return btoa(String.fromCharCode(...value))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

export async function sha256(crypto: Crypto, value: Bytes): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', value);

  return base64url(new Uint8Array(digest));
}

/** Best effort. Call only for byte arrays you own. */
export function clearOwnedBytes(bytes: Uint8Array): void {
  bytes.fill(0);
}
