import { createHash, randomUUID } from 'node:crypto';

import { assistantBudgetConfig, grantAssistantBalance } from '@nive/backend-assistant';
import type { DatabaseResource } from '@visomi-stack/backend-db';

export const inventedBudgetEnvironment = {
  ASSISTANT_MODEL_PRICES: JSON.stringify({
    standard: { inputTokens: 1_000_000, cacheReadTokens: 200_000, cacheWriteTokens: 500_000, outputTokens: 1_000_000 },
    high: { inputTokens: 2_000_000, cacheReadTokens: 300_000, cacheWriteTokens: 750_000, outputTokens: 2_000_000 },
  }),
  ASSISTANT_MONTHLY_SERVER_MINUTES: '1000',
};
export const inventedBudget = assistantBudgetConfig(inventedBudgetEnvironment);

export const maximum = (totalInputTokens: number) => ({ totalInputTokens, outputTokens: 0 });

export const usage = (inputTokens: number) => ({
  inputTokens,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});

export function syntheticGrant(db: DatabaseResource['db'], userId: string) {
  return grantAssistantBalance(db, userId, (email) => createHash('sha256').update(email).digest('hex'));
}

export async function verifiedAssistantUser(database: DatabaseResource, email = `${randomUUID()}@example.test`) {
  const id = randomUUID();

  await database.pool.query('INSERT INTO auth_users (id, email, email_verified_at) VALUES ($1, $2, now())', [
    id,
    email,
  ]);

  return id;
}
