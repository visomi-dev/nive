import { expect, it } from 'vitest';

import { utcBudgetMonth } from './budget';
import { assistantBudgetConfig, modelCharge } from './prices';

const normal = {
  inputTokens: 1_000_000,
  cacheReadTokens: 500_000,
  cacheWriteTokens: 1_500_000,
  outputTokens: 2_000_000,
};
const high = {
  inputTokens: 3_000_000,
  cacheReadTokens: 1_000_000,
  cacheWriteTokens: 2_000_000,
  outputTokens: 4_000_000,
};
const settings = {
  ASSISTANT_MODEL_PRICES: JSON.stringify({ standard: normal, high }),
  ASSISTANT_MONTHLY_SERVER_MINUTES: '50',
};
const { prices } = assistantBudgetConfig(settings);
const usage = { inputTokens: 99_997, cacheReadTokens: 2, cacheWriteTokens: 1, outputTokens: 1 };

it('switches the rate for all usage above 100,000 total input tokens, including cached tokens', () => {
  expect(modelCharge(prices, usage).cost).toBe(BigInt(100_002));
  expect(modelCharge(prices, { ...usage, cacheReadTokens: 3 }).cost).toBe(BigInt(300_000));
});

it('rounds up once per call and preserves integer precision for large usage', () => {
  expect(modelCharge(prices, { inputTokens: 0, cacheReadTokens: 1, cacheWriteTokens: 0, outputTokens: 0 }).cost).toBe(
    BigInt(1),
  );
  const max = 2_147_483_647;
  const full = { inputTokens: max, outputTokens: max, cacheReadTokens: max, cacheWriteTokens: max };
  const parsed = assistantBudgetConfig({
    ...settings,
    ASSISTANT_MODEL_PRICES: JSON.stringify({ standard: normal, high: full }),
  });

  const maximum = BigInt(max);
  const numerator = BigInt(4) * maximum * maximum;

  expect(modelCharge(parsed.prices, full).cost).toBe((numerator + BigInt(999_999)) / BigInt(1_000_000));
  expect(() => modelCharge(prices, { ...usage, inputTokens: 0.1 })).toThrow('assistant_model_usage_invalid');
});

it.each([
  '',
  '{}',
  JSON.stringify({ standard: normal, high: normal }),
  JSON.stringify({ standard: high, high: normal }),
])('rejects missing or invalid prices', (ASSISTANT_MODEL_PRICES) => {
  expect(() => assistantBudgetConfig({ ...settings, ASSISTANT_MODEL_PRICES })).toThrow('assistant_prices_invalid');
});

it.each(['', '0', '1.5', '36000'])('rejects an invalid server-minute cap', (ASSISTANT_MONTHLY_SERVER_MINUTES) => {
  expect(() => assistantBudgetConfig({ ...settings, ASSISTANT_MONTHLY_SERVER_MINUTES })).toThrow(
    'assistant_server_cap_invalid',
  );
});

it('changes the calendar budget at midnight UTC across a year boundary', () => {
  expect(utcBudgetMonth(Date.parse('2026-12-31T23:59:59.999Z'))).toEqual({
    key: '2026-12-01',
    start: new Date('2026-12-01T00:00:00Z'),
    end: new Date('2027-01-01T00:00:00Z'),
  });
  expect(utcBudgetMonth(Date.parse('2027-01-01T00:00:00Z')).key).toBe('2027-01-01');
});
