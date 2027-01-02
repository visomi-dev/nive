import { expect, it } from 'vitest';
import { generateVAPIDKeys } from 'web-push';

import { inventedBudget, inventedBudgetEnvironment } from '../tests/support/assistant-budget';

import { workerConfig } from './config';

const databaseUrl = 'postgresql://postgres@127.0.0.1/fixture';
const redisUrl = 'redis://127.0.0.1:6379/1';
const assistant = {
  ...inventedBudgetEnvironment,
  ASSISTANT_JOBS: 'on',
  NODE_ENV: 'development',
  DATABASE_URL: databaseUrl,
  QUEUE_REDIS_URL: redisUrl,
  REALTIME_REDIS_URL: 'redis://127.0.0.1:6379/0',
};
const { publicKey, privateKey } = generateVAPIDKeys();
const payments = {
  DATABASE_URL: databaseUrl,
  WEB_PUSH_PUBLIC_KEY: publicKey,
  WEB_PUSH_PRIVATE_KEY: privateKey,
};

it('preserves the assistant opt-in and recognizes the Web Push keys', () => {
  expect(workerConfig({ NODE_ENV: 'production' })).toBeUndefined();
  expect(workerConfig({ ...assistant, ASSISTANT_JOBS: 'true' })).toBeUndefined();
  expect(workerConfig(assistant)).toEqual({
    databaseUrl,
    assistant: { redisUrl, concurrency: 2, budget: inventedBudget },
    payments: undefined,
    documents: false,
  });
  expect(workerConfig({ ...assistant, ...payments, NODE_ENV: 'test' })).toMatchObject({
    databaseUrl,
    assistant: { redisUrl, concurrency: 2, budget: inventedBudget },
    payments: { publicKey, privateKey },
  });
});

it.each(['production', 'staging', undefined])('refuses to run the fake model in %s', (NODE_ENV) => {
  expect(() => workerConfig({ ...assistant, NODE_ENV })).toThrow('assistant_worker_environment_unsupported');
});

it('enables documents independently of the consumer and payment delivery', () => {
  expect(workerConfig({ DATABASE_URL: databaseUrl, DOCUMENT_STORAGE: 'on', NODE_ENV: 'production' })).toEqual({
    databaseUrl,
    assistant: undefined,
    payments: undefined,
    documents: true,
  });
  expect(workerConfig({ ...assistant, ...payments, DOCUMENT_STORAGE: 'on' })).toMatchObject({
    assistant: { redisUrl, concurrency: 2, budget: inventedBudget },
    payments: { publicKey, privateKey },
    documents: true,
  });
});

it('allows reminders in production with only the database and VAPID keys', () => {
  expect(workerConfig({ ...payments, NODE_ENV: 'production', QUEUE_REDIS_URL: 'not a URL' })).toEqual({
    databaseUrl,
    assistant: undefined,
    payments: { publicKey, privateKey, subject: 'https://gonive.com' },
    documents: false,
  });
});

it('refuses the fake model in production even when the other modes are enabled', () => {
  expect(() => workerConfig({ ...assistant, ...payments, DOCUMENT_STORAGE: 'on', NODE_ENV: 'production' })).toThrow(
    'assistant_worker_environment_unsupported',
  );
});

it.each([
  { QUEUE_REDIS_URL: '' },
  { QUEUE_REDIS_URL: 'https://example.test' },
  { ASSISTANT_JOB_CONCURRENCY: '0' },
  { ASSISTANT_JOB_CONCURRENCY: '11' },
  { ASSISTANT_JOB_CONCURRENCY: '1.5' },
])('rejects invalid assistant settings %j', (override) => {
  expect(() => workerConfig({ ...assistant, ...override })).toThrow('assistant_worker_configuration_invalid');
});

it('rejects a missing or invalid worker database or VAPID pair', () => {
  expect(() => workerConfig({ WEB_PUSH_PUBLIC_KEY: publicKey, WEB_PUSH_PRIVATE_KEY: privateKey })).toThrow(
    'worker_database_configuration_invalid',
  );
  expect(() => workerConfig({ ...assistant, DATABASE_URL: 'postgresql:///bad' })).toThrow(
    'worker_database_configuration_invalid',
  );
  expect(() => workerConfig({ DATABASE_URL: databaseUrl, WEB_PUSH_PUBLIC_KEY: publicKey })).toThrow(
    'web_push_configuration_invalid',
  );
  expect(() => workerConfig({ ...payments, WEB_PUSH_PRIVATE_KEY: 'invalid' })).toThrow(
    'web_push_configuration_invalid',
  );
});

it('requires valid prices and a separate server budget when enabled', () => {
  expect(() => workerConfig({ ...assistant, ASSISTANT_MODEL_PRICES: '' })).toThrow('assistant_prices_invalid');
  expect(() => workerConfig({ ...assistant, ASSISTANT_MONTHLY_SERVER_MINUTES: '' })).toThrow(
    'assistant_server_cap_invalid',
  );
});
