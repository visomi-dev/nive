import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

import { assistantJobs } from './schema-assistant';
import { users } from './schema-auth';

export const documentPrefix = 'documents/';

export const documentLimits = {
  partBytes: 1_048_576,
  fileBytes: 10_000_000 + 65_536,
  accountBytes: 1_000_000_000,
  pageSize: 100,
} as const;

export const documents = pgTable(
  'documents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    ciphertextBytes: integer('ciphertext_bytes').notNull(),
    receivedBytes: integer('received_bytes').notNull().default(0),
    state: text('state', { enum: ['pending', 'ready', 'deleting'] })
      .notNull()
      .default('pending'),
    cleanupAt: timestamp('cleanup_at', { withTimezone: true }),
    lastPartWriteAt: timestamp('last_part_write_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('documents_owner_id').on(t.userId, t.id),
    index('documents_cleanup_idx')
      .on(t.cleanupAt)
      .where(sql`${t.cleanupAt} IS NOT NULL`),
    check(
      'documents_size',
      sql`${t.ciphertextBytes} BETWEEN 1 AND ${sql.raw(String(documentLimits.fileBytes))}
      AND ${t.receivedBytes} BETWEEN 0 AND ${t.ciphertextBytes}`,
    ),
    check(
      'documents_state',
      sql`(${t.state} = 'ready' AND ${t.cleanupAt} IS NULL AND ${t.receivedBytes} = ${t.ciphertextBytes})
      OR (${t.state} IN ('pending', 'deleting') AND ${t.cleanupAt} IS NOT NULL)`,
    ),
  ],
);

export const assistantJobDocuments = pgTable(
  'assistant_job_documents',
  {
    userId: uuid('user_id').notNull(),
    jobId: uuid('job_id').notNull(),
    documentId: uuid('document_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.jobId, t.documentId] }),
    index('assistant_job_documents_document_idx').on(t.documentId),
    foreignKey({
      name: 'assistant_job_documents_job_owner_fk',
      columns: [t.userId, t.jobId],
      foreignColumns: [assistantJobs.userId, assistantJobs.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'assistant_job_documents_document_owner_fk',
      columns: [t.userId, t.documentId],
      foreignColumns: [documents.userId, documents.id],
    }).onDelete('cascade'),
  ],
);
