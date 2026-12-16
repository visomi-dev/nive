export const telemetryFeatures = [
  'api',
  'app',
  'auth',
  'onboarding',
  'vault',
  'household',
  'accounts',
  'transactions',
  'budgets',
  'debt_plans',
  'goals',
  'imports',
  'realtime',
  'runtime',
  'mcp',
  'observability',
  'site',
] as const;

export type TelemetryFeature = (typeof telemetryFeatures)[number];
