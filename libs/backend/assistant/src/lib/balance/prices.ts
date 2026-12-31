import { z } from 'zod';

const maxInt = 2_147_483_647;
const inputTierThreshold = 100_000;
const tokensPerMillion = BigInt(1_000_000);

const count = z.number().int().min(0).max(maxInt);
const usageSchema = z.object({
  inputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  outputTokens: count,
});
const maximumSchema = z.object({ totalInputTokens: count, outputTokens: count });

export type ModelUsage = z.infer<typeof usageSchema>;
export type ModelCallMaximum = z.infer<typeof maximumSchema>;

const buckets = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'] as const;
const rateSchema = usageSchema.extend({ inputTokens: count.positive(), outputTokens: count.positive() }).strict();
const priceSchema = z
  .object({ standard: rateSchema, high: rateSchema })
  .strict()
  .refine(
    ({ standard, high }) =>
      buckets.every((key) => high[key] >= standard[key]) && buckets.some((key) => high[key] > standard[key]),
  );

type Prices = z.infer<typeof priceSchema>;
export type AssistantBudget = ReturnType<typeof assistantBudgetConfig>;

export function assistantBudgetConfig(environment: NodeJS.ProcessEnv) {
  let rawPrices: unknown;

  try {
    rawPrices = JSON.parse(environment['ASSISTANT_MODEL_PRICES'] ?? '');
  } catch {
    throw new Error('assistant_prices_invalid');
  }

  const prices = priceSchema.safeParse(rawPrices);

  if (!prices.success) {
    throw new Error('assistant_prices_invalid');
  }

  const minutes = environment['ASSISTANT_MONTHLY_SERVER_MINUTES'] ?? '';
  const monthlyServerMs = Number(minutes) * 60_000;

  if (!/^[1-9]\d*$/.test(minutes) || !Number.isSafeInteger(monthlyServerMs) || monthlyServerMs > maxInt) {
    throw new Error('assistant_server_cap_invalid');
  }

  return { prices: prices.data, monthlyServerMs };
}

function totalInput(usage: ModelUsage) {
  return usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}

function ratesFor(prices: Prices, inputTokens: number) {
  return inputTokens > inputTierThreshold ? prices.high : prices.standard;
}

function roundedCharge(numerator: bigint) {
  return (numerator + tokensPerMillion - BigInt(1)) / tokensPerMillion;
}

export function modelCharge(prices: Prices, input: ModelUsage) {
  const parsed = usageSchema.safeParse(input);

  if (!parsed.success) {
    throw new Error('assistant_model_usage_invalid');
  }

  const usage = parsed.data;
  const rates = ratesFor(prices, totalInput(usage));
  const numerator = buckets.reduce((sum, key) => sum + BigInt(usage[key]) * BigInt(rates[key]), BigInt(0));

  return { usage, cost: roundedCharge(numerator) };
}

export function maximumModelCharge(prices: Prices, input: ModelCallMaximum) {
  const parsed = maximumSchema.safeParse(input);

  if (!parsed.success) {
    throw new Error('assistant_model_usage_invalid');
  }

  const { totalInputTokens, outputTokens } = parsed.data;
  const rates = ratesFor(prices, totalInputTokens);
  const inputRate = Math.max(rates.inputTokens, rates.cacheReadTokens, rates.cacheWriteTokens);
  const numerator = BigInt(totalInputTokens) * BigInt(inputRate) + BigInt(outputTokens) * BigInt(rates.outputTokens);

  return { maximum: parsed.data, cost: roundedCharge(numerator) };
}

export function withinModelBounds(actual: ModelUsage, maximum: ModelCallMaximum) {
  return totalInput(actual) <= maximum.totalInputTokens && actual.outputTokens <= maximum.outputTokens;
}
