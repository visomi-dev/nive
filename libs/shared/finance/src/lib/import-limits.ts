import type { ImportReconciliationRow } from './import-reconciliation';

export const maxPersonalImportRows = 2000;
export const maxStatementFileRows = 12_000;
export const maxPersonalImportCandidates = 10;
export const maxPersonalImportTargets = maxPersonalImportRows * maxPersonalImportCandidates;

export function limitImportCandidates<T extends ImportReconciliationRow>(entry: T): T {
  if (entry.candidateIds.length <= maxPersonalImportCandidates) {
    return entry;
  }

  // This row has too many plausible claims to safely offer a subset as the review.
  return { ...entry, reason: 'too_many_matches', allowedChoices: ['skip'], candidateIds: [], decision: undefined };
}
