import { expect, it } from 'vitest';

import {
  correctAssistantProposalLine,
  removeAssistantProposalLine,
  type AssistantProposal,
} from './assistant-proposal';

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

it('removes or corrects a line without mutating the original proposal or losing its provenance', () => {
  const original = structuredClone(proposal);
  const line = proposal.entries[0];
  const replacement = { ...line, amountMinor: '2800', source: { format: 'csv', row: 5 } };

  expect(removeAssistantProposalLine(proposal, 0)).toEqual({ ...proposal, entries: [] });
  expect(correctAssistantProposalLine(proposal, 0, replacement)).toEqual({
    ...proposal,
    entries: [{ ...replacement, source: line.source }],
  });
  expect(proposal).toEqual(original);
});

it('rejects invalid proposals, indices and replacement lines', () => {
  expect(removeAssistantProposalLine({ ...proposal, version: 2 }, 0)).toBeUndefined();
  expect(removeAssistantProposalLine(proposal, -1)).toBeUndefined();
  expect(correctAssistantProposalLine(proposal, 1, proposal.entries[0])).toBeUndefined();
  expect(correctAssistantProposalLine(proposal, 0, { ...proposal.entries[0], amountMinor: '0' })).toBeUndefined();
});
