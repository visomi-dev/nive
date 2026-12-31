import type { AssistantProposal } from '@nive/finance';

export { assistantProposal, type AssistantProposal } from '@nive/finance';

// Stage by the server's job and result IDs. Only a finished lease publishes the reference.
export type ProposalSink = (
  jobId: string,
  proposal: AssistantProposal,
  signal: AbortSignal,
  resultId: string,
) => Promise<void>;
