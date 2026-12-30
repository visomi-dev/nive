export { createDatabase } from './lib/database';
export type { Database, DatabaseResource } from './lib/database';
export * as authSchema from './lib/schema-auth';
export * as notificationSchema from './lib/schema-notifications';
export * as persistenceSchema from './lib/schema-persistence';
export * as vaultSchema from './lib/schema-vault';
export { DATABASE, DATABASE_POOL } from './lib/tokens';
export type { BackupObjects } from './lib/backup-objects';
export { productPolicyHash } from './lib/policy-hash';
