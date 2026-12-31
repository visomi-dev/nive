import { maxPartPlaintextBytes } from './document-framing';
import {
  AssistantJobFormatError,
  boundedInt,
  clearOwnedBytes,
  digestText,
  formatOperation,
  jobCoordinates,
  protocolId,
  requireFormat,
  type Bytes,
  type JobContext,
} from './encoding';
import { copyEnvelope, openEnvelope, sealEnvelope, type JobRoot } from './envelope';

export const maxRoundArtifactBytes = maxPartPlaintextBytes;

export type RoundArtifactContext = JobContext &
  Readonly<{ round: number; manifestDigest: string }> &
  Readonly<
    | { purpose: 'change-request'; priorResultRevision: number }
    | { purpose: 'checkpoint'; step: number }
    | { purpose: 'result'; resultRevision: number }
  >;

export type HandoffReceiptContext = JobContext &
  Readonly<{ keyFingerprint: string; runId: string; offerId: string; phoneChallenge: string; manifestDigest: string }>;

function roundCoordinates(context: RoundArtifactContext) {
  const job = jobCoordinates(context);
  const manifest = digestText(context.manifestDigest);

  switch (context.purpose) {
    case 'change-request':
      return [
        context.purpose,
        ...job,
        boundedInt(context.round, 2, 6),
        manifest,
        boundedInt(context.priorResultRevision, 1),
      ] as const;
    case 'checkpoint':
      return [context.purpose, ...job, boundedInt(context.round, 1, 6), manifest, boundedInt(context.step, 1)] as const;
    case 'result':
      return [
        context.purpose,
        ...job,
        boundedInt(context.round, 1, 6),
        manifest,
        boundedInt(context.resultRevision, 1),
      ] as const;
    default:
      throw new AssistantJobFormatError();
  }
}

function receiptCoordinates(context: HandoffReceiptContext) {
  return [
    'handoff-receipt',
    ...jobCoordinates(context),
    digestText(context.keyFingerprint),
    protocolId(context.runId),
    protocolId(context.offerId),
    digestText(context.phoneChallenge),
    digestText(context.manifestDigest),
  ] as const;
}

export function sealRoundArtifact(
  crypto: Crypto,
  root: JobRoot,
  context: RoundArtifactContext,
  input: Uint8Array,
): Promise<Bytes> {
  return formatOperation(async () => {
    const coordinates = roundCoordinates(context);

    requireFormat(input instanceof Uint8Array && input.byteLength <= maxRoundArtifactBytes);
    const plaintext = Uint8Array.from(input);

    try {
      const sealed = await sealEnvelope(crypto, root, coordinates, plaintext);

      return sealed;
    } finally {
      clearOwnedBytes(plaintext);
    }
  });
}

export function openRoundArtifact(
  crypto: Crypto,
  root: JobRoot,
  expected: RoundArtifactContext,
  input: Uint8Array,
): Promise<Bytes> {
  return formatOperation(() =>
    openEnvelope(crypto, root, roundCoordinates(expected), copyEnvelope(input, 0, maxRoundArtifactBytes)),
  );
}

export function sealHandoffReceipt(crypto: Crypto, root: JobRoot, context: HandoffReceiptContext): Promise<Bytes> {
  return formatOperation(() => sealEnvelope(crypto, root, receiptCoordinates(context), new Uint8Array()));
}

export function openHandoffReceipt(
  crypto: Crypto,
  root: JobRoot,
  expected: HandoffReceiptContext,
  input: Uint8Array,
): Promise<void> {
  return formatOperation(async () => {
    await openEnvelope(crypto, root, receiptCoordinates(expected), copyEnvelope(input, 0, 0));
  });
}
