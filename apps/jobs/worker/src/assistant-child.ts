import { runAssistantChild } from './assistant-child-runtime';

runAssistantChild(async (job) => {
  const { fakeAgentJob } = await import('./fake-agent');

  return fakeAgentJob(job);
});
