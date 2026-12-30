import { getTableConfig } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';

import { assistantJobs } from './schema-assistant';
import { users } from './schema-auth';
import { assistantJobDocuments, documentLimits, documents } from './schema-documents';

it('binds documents to their owner and enforces that both sides of a job link share that owner', () => {
  const document = getTableConfig(documents);
  const link = getTableConfig(assistantJobDocuments);

  expect(document.foreignKeys.map(({ reference, onDelete }) => [reference().foreignTable, onDelete])).toEqual([
    [users, 'cascade'],
  ]);
  expect(getTableConfig(assistantJobs).uniqueConstraints[0].columns).toEqual([assistantJobs.userId, assistantJobs.id]);
  expect(document.uniqueConstraints[0].columns).toEqual([documents.userId, documents.id]);
  expect(
    link.foreignKeys.map(({ reference, onDelete }) => {
      const { columns, foreignColumns } = reference();

      return [columns.map(({ name }) => name), foreignColumns, onDelete];
    }),
  ).toEqual([
    [['user_id', 'job_id'], [assistantJobs.userId, assistantJobs.id], 'cascade'],
    [['user_id', 'document_id'], [documents.userId, documents.id], 'cascade'],
  ]);
  expect(document.checks.map(({ name }) => name)).toEqual(['documents_size', 'documents_state']);
  expect(documentLimits.fileBytes).toBe(10_065_536);
});
