import { expect, it } from 'vitest';

import { workerConfig } from './config';

const enabled = {
  ASSISTANT_JOBS: 'on',
  DATABASE_URL: 'postgresql://postgres@127.0.0.1/fixture',
  QUEUE_REDIS_URL: 'redis://127.0.0.1:6379/1',
  REALTIME_REDIS_URL: 'redis://127.0.0.1:6379/0',
};

it('requires an explicit opt-in in every environment', () => {
  expect(workerConfig({ NODE_ENV: 'production' })).toBeUndefined();
  expect(workerConfig({ ...enabled, ASSISTANT_JOBS: 'true' })).toBeUndefined();
  expect(workerConfig(enabled)).toEqual({
    databaseUrl: enabled.DATABASE_URL,
    redisUrl: enabled.QUEUE_REDIS_URL,
    concurrency: 2,
  });
});

it('refuses the synthetic handler in production', () => {
  expect(() => workerConfig({ ...enabled, NODE_ENV: 'production' })).toThrow('assistant_synthetic_in_production');
});

it.each([
  { QUEUE_REDIS_URL: '' },
  { QUEUE_REDIS_URL: 'https://example.test' },
  { DATABASE_URL: 'postgresql:///bad' },
  { ASSISTANT_JOB_CONCURRENCY: '0' },
  { ASSISTANT_JOB_CONCURRENCY: '11' },
  { ASSISTANT_JOB_CONCURRENCY: '1.5' },
])('rejects invalid runtime settings %j', (override) => {
  expect(() => workerConfig({ ...enabled, ...override })).toThrow('assistant_worker_configuration_invalid');
});
