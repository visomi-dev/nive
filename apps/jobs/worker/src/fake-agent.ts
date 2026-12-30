import { createAssistantJobHandler, createScriptedModel, type AssistantProposal } from '@nive/backend-assistant';
import { z } from 'zod';

const proposal: AssistantProposal = {
  version: 1,
  entries: [
    {
      source: { format: 'csv', row: 2 },
      kind: 'expense',
      date: '2026-01-02',
      currency: 'MXN',
      amountMinor: '2500',
      note: 'Synthetic purchase',
      category: null,
      needsReview: true,
    },
  ],
  questions: [],
  warnings: [],
  documents: [{ status: 'read' }],
};
const usage = { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50 };

export const fakeAgentJob = createAssistantJobHandler({
  openDocument: async () => ({
    mediaType: 'text/csv',
    bytes: new TextEncoder().encode('date,amount,note\n2026-01-02,25.00,Synthetic purchase\n'),
  }),
  toolsFor: (document) => [
    {
      name: 'read_fixture',
      description: 'Read the synthetic statement for this job.',
      input: z.strictObject({}),
      run: async () => new TextDecoder().decode(document.bytes),
    },
  ],
  createModel: () =>
    createScriptedModel([
      { stopReason: 'tool_calls', calls: [{ name: 'read_fixture', input: {} }], usage },
      { stopReason: 'complete', result: proposal, usage },
    ]),
  maxCallCost: () => 0,
  reportUsage: () => undefined,
  sink: async () => undefined,
});
