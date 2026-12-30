import { getTableConfig } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';

import { assistantJobs, assistantJobSteps } from './schema-assistant';
import { users } from './schema-auth';

it('binds assistant jobs to their owner and checkpoints to their job', () => {
  const jobs = getTableConfig(assistantJobs);
  const steps = getTableConfig(assistantJobSteps);

  expect(jobs.foreignKeys.map((key) => [key.reference().foreignTable, key.onDelete])).toEqual([[users, 'cascade']]);
  expect(steps.foreignKeys.map((key) => [key.reference().foreignTable, key.onDelete])).toEqual([
    [assistantJobs, 'cascade'],
  ]);
  expect(steps.primaryKeys[0].columns).toEqual([assistantJobSteps.jobId, assistantJobSteps.number]);
  expect(
    jobs.indexes.some(({ config }) => config.unique && config.name === 'assistant_jobs_one_running_per_user'),
  ).toBe(true);
  expect(jobs.checks.map(({ name }) => name)).toContain('assistant_jobs_ranges');
});
