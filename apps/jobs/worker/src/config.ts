import { assistantBudgetConfig, assistantJobsEnabled } from '@nive/backend-assistant';
import { documentStorageEnabled } from '@nive/backend-assistant/documents';
import { webPushConfig } from '@nive/backend-notifications';

export function workerConfig(environment: NodeJS.ProcessEnv) {
  const assistantEnabled = assistantJobsEnabled(environment);
  const paymentsEnabled = environment['PAYMENT_REMINDERS'] === 'on';
  const documents = documentStorageEnabled(environment);

  if (!assistantEnabled && !paymentsEnabled && !documents) {
    return undefined;
  }

  const nodeEnv = environment['NODE_ENV'];

  if (assistantEnabled && nodeEnv !== 'development' && nodeEnv !== 'test') {
    throw new Error('assistant_worker_environment_unsupported');
  }

  const databaseUrl = environment['DATABASE_URL'] ?? '';
  const database = URL.parse(databaseUrl);

  if (!database?.hostname || !['postgres:', 'postgresql:'].includes(database.protocol)) {
    throw new Error('worker_database_configuration_invalid');
  }

  const payments = paymentsEnabled ? webPushConfig(environment) : undefined;

  if (paymentsEnabled && !payments) {
    throw new Error('payment_reminders_configuration_invalid');
  }

  return {
    databaseUrl,
    assistant: assistantEnabled ? assistantConfig(environment) : undefined,
    payments,
    documents,
  };
}

export type AssistantWorkerConfig = ReturnType<typeof assistantConfig>;

function assistantConfig(environment: NodeJS.ProcessEnv) {
  const redisUrl = environment['QUEUE_REDIS_URL'] ?? '';
  const redis = URL.parse(redisUrl);
  const concurrency = Number(environment['ASSISTANT_JOB_CONCURRENCY'] ?? '2');

  if (
    !redis?.hostname ||
    !['redis:', 'rediss:'].includes(redis.protocol) ||
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 10
  ) {
    throw new Error('assistant_worker_configuration_invalid');
  }

  return { redisUrl, concurrency, budget: assistantBudgetConfig(environment) };
}
