import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

import {
  householdImportByteLimit,
  householdImportFile,
  householdImportIssueLimit,
  householdImportRow,
  HouseholdImportRowsError,
  type HouseholdImportIssue,
} from './household-protocol';

async function readImportJson(path: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => {
    throw new Error('household_import_file');
  });

  try {
    const info = await file.stat();

    if (!info.isFile() || info.size > householdImportByteLimit) {
      throw new Error('household_import_file');
    }

    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;

    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);

      if (bytesRead === 0) {
        break;
      }

      length += bytesRead;
    }

    if (length !== info.size) {
      throw new Error('household_import_file');
    }

    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))) as unknown;
  } catch {
    throw new Error('household_import_file');
  } finally {
    await file.close();
  }
}

export async function readHouseholdImport(path: string, requestedScope?: string) {
  const contents = await readImportJson(path);
  const file = householdImportFile.safeParse(contents);

  if (!file.success) {
    throw new Error('household_import_format');
  }

  const { scopeId, rows } = file.data;

  if (requestedScope !== undefined && requestedScope !== scopeId) {
    throw new Error('household_import_scope');
  }

  const issues: HouseholdImportIssue[] = [];
  const parsed = rows.flatMap((row, index) => {
    const result = householdImportRow.safeParse(row);

    if (result.success) {
      return [result.data];
    }

    if (issues.length < householdImportIssueLimit) {
      issues.push({ row: index + 1, reason: 'invalid_row' });
    }

    return [];
  });

  if (issues.length) {
    throw new HouseholdImportRowsError(issues);
  }

  return { scopeId, rows: parsed };
}
