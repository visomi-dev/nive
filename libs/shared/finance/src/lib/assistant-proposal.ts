import { z } from 'zod';

import { maxPersonalImportRows } from './import-limits';
import { importRow } from './imports';

const reviewNotes = z.array(z.string().trim().min(1).max(240)).max(20);

export const assistantProposal = z.strictObject({
  version: z.literal(1),
  entries: z.array(importRow).max(maxPersonalImportRows),
  questions: reviewNotes,
  warnings: reviewNotes,
  documents: z.tuple([z.strictObject({ status: z.enum(['read', 'unreadable', 'unsupported']) })]),
});

export type AssistantProposal = z.infer<typeof assistantProposal>;

function parseLine(proposal: unknown, index: number) {
  const result = assistantProposal.safeParse(proposal);

  return result.success && Number.isInteger(index) && index >= 0 && index < result.data.entries.length
    ? result.data
    : undefined;
}

export function removeAssistantProposalLine(proposal: unknown, index: number): AssistantProposal | undefined {
  const parsed = parseLine(proposal, index);

  if (parsed) {
    parsed.entries.splice(index, 1);
  }

  return parsed;
}

export function correctAssistantProposalLine(
  proposal: unknown,
  index: number,
  replacement: unknown,
): AssistantProposal | undefined {
  const parsed = parseLine(proposal, index);
  const line = importRow.safeParse(replacement);

  if (!parsed || !line.success) {
    return undefined;
  }

  parsed.entries[index] = { ...line.data, source: parsed.entries[index].source };

  return parsed;
}
