import type { assistantSchema } from '@visomi-stack/backend-db';
import { jobLimits } from '@visomi-stack/backend-db/assistant-job-policy';

export type JobState = (typeof assistantSchema.jobStates)[number];
export type JobFailureCode = (typeof assistantSchema.jobFailureCodes)[number];
export type ChangeRoundCode = (typeof assistantSchema.changeRoundCodes)[number];
export type TemporaryFailure = 'temporary_network' | 'temporary_provider';

export type JobOutcome =
  | { state: 'ready' | 'waiting_app' | 'change_off_topic' }
  | { state: 'temporary_failure'; code: TemporaryFailure }
  | { state: 'permanent_failure' };

export const terminalStates: JobState[] = ['confirmed', 'discarded', 'expired', 'failed'];
export const finishedPartStates: JobState[] = ['ready', ...terminalStates];

export const leaseMs = 30_000;
export const reviewWindowMs = 7 * 24 * 60 * 60 * 1000;
export { changeOffTopicCode, maxChangeRounds } from '@visomi-stack/backend-db/assistant-job-policy';

export function assistantJobsEnabled(environment: NodeJS.ProcessEnv) {
  return environment['ASSISTANT_JOBS'] === 'on';
}

export function retryDelay(attempt: number, jitter = Math.random()): number | undefined {
  return attempt < jobLimits.attempts ? Math.round(10_000 * 4 ** (attempt - 1) * (1 + jitter / 2)) : undefined;
}

export function isJobId(value: string): boolean {
  return /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}
