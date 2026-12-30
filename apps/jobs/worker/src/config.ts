const supportedEnvironments = new Set<string | undefined>(['development', 'test']);

export function workerConfig(environment: NodeJS.ProcessEnv) {
  if (environment['ASSISTANT_JOBS'] !== 'on') {
    return undefined;
  }

  if (!supportedEnvironments.has(environment['NODE_ENV'])) {
    throw new Error('assistant_worker_environment_unsupported');
  }

  const databaseUrl = environment['DATABASE_URL'] ?? '';
  const redisUrl = environment['QUEUE_REDIS_URL'] ?? '';
  const database = URL.parse(databaseUrl);
  const redis = URL.parse(redisUrl);
  const concurrency = Number(environment['ASSISTANT_JOB_CONCURRENCY'] ?? '2');

  if (
    !database?.hostname ||
    !['postgres:', 'postgresql:'].includes(database.protocol) ||
    !redis?.hostname ||
    !['redis:', 'rediss:'].includes(redis.protocol) ||
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 10
  ) {
    throw new Error('assistant_worker_configuration_invalid');
  }

  return { databaseUrl, redisUrl, concurrency };
}
