import { type ImportBatch, type ImportReconciliationPlan, type ImportReconciliationRowOptions } from '@nive/finance';

import type { ReviewedImportAccount } from '../import-account/import-account';

export function invoiceDestinations(
  requestId: string,
  reviewed: readonly ReviewedImportAccount[],
  options: readonly ImportReconciliationRowOptions[],
): { plan: ImportReconciliationPlan; accountIds: (string | null)[] } {
  const accountIds: (string | null)[] = [];
  const groups: ImportBatch['groups'] = [];
  const rowsByGroup: ImportReconciliationPlan['rows'][] = [];
  const rowOptions: ImportReconciliationRowOptions[] = [];
  const positions: ImportReconciliationRowOptions['position'][][] = [];

  // The editor follows file order. Finance takes one group per destination.
  for (const { accountId, group } of reviewed) {
    const existing = accountId === null ? -1 : accountIds.indexOf(accountId);
    const index = existing === -1 ? groups.length : existing;
    const offset = groups[index]?.rows.length ?? 0;

    if (existing === -1) {
      accountIds.push(accountId);
      groups.push({ ...group, rows: [] });
      rowsByGroup.push([]);
    }

    groups[index].rows.push(...group.rows);
    positions.push(group.rows.map((_, row) => ({ group: index + 1, row: offset + row + 1 })));
  }

  for (const [index, { rows }] of reviewed.entries()) {
    for (const entry of rows) {
      const position = positions[index][entry.position.row - 1];
      const competingPositions = entry.competingPositions.map(({ group, row }) => positions[group - 1][row - 1]);

      rowsByGroup[position.group - 1].push({ ...entry, position, competingPositions });
    }
  }

  for (const option of options) {
    const { group, row } = option.position;

    rowOptions.push({ ...option, position: positions[group - 1][row - 1] });
  }

  return { plan: { version: 1, batch: { requestId, groups }, rowOptions, rows: rowsByGroup.flat() }, accountIds };
}
