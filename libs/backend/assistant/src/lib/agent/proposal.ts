import { importRow, maxPersonalImportRows } from '@nive/finance';
import { z } from 'zod';

const reviewNotes = z.array(z.string().trim().min(1).max(240)).max(20);

export const assistantProposal = z.strictObject({
  version: z.literal(1),
  entries: z.array(importRow).max(maxPersonalImportRows),
  questions: reviewNotes,
  warnings: reviewNotes,
  documents: z.tuple([z.strictObject({ status: z.enum(['read', 'unreadable', 'unsupported']) })]),
});

export type AssistantProposal = z.infer<typeof assistantProposal>;
export type ProposalSink = (jobId: string, proposal: AssistantProposal, signal: AbortSignal) => Promise<void>;
