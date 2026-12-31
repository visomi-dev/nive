// The host and fixture commands load .env or their own compose.env, respectively.
export const noE2e = [
  'docs/**',
  '**/*.md',
  '.env.example',
  '**/eslint.config.{js,cjs,mjs,ts,cts,mts}',
  'tools/lint-rules/**',
  'apps/jobs/worker/**',
  'libs/backend/assistant{,-documents-reader}/**',
  // The assistant job format has its own Chromium integration test and no application consumers.
  'libs/shared/assistant-job-format/**',
  'libs/backend/db/src/assistant-job-policy.ts',
  'libs/backend/db/src/lib/schema-{assistant,assistant-balance,documents}.ts',
  'apps/web/api/src/documents/**',
  'apps/web/api/src/assistant/**',
  // These scripts are exercised by deployment, operator, and unit checks.
  'tools/deployment/{affected.spec,bimi-check,bimi-check.spec,close-account,close-account-db,close-account.integration,close-account.spec,data-operation-storage,jaeger-check,reset-all-data,reset-all-data.integration,reset-all-data.spec,resolve-browser-error,resolve-browser-error.spec,smoke,telemetry-report,telemetry-report.spec}.mjs',
  'tools/deployment/container.sh',
  'tools/vault-review/**',
] as const;
