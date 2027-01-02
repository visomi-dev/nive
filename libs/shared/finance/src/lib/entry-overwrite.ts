const personalFields = ['id', 'movement', 'category', 'voided', 'revision', 'revisions'];
const movementFields = ['kind', 'accountId', 'amountMinor', 'date', 'note', 'destinationId'];
const householdFields = [
  'id',
  'date',
  'amountMinor',
  'voided',
  'description',
  'payerId',
  'memberId',
  'group',
  'note',
  'account',
  'accountId',
  'fromAccountId',
  'toAccountId',
];

function hasOnlyFields(value: object, fields: readonly string[]) {
  return Object.entries(value).every(([key, field]) => field === undefined || fields.includes(key));
}

/** Only fields listed in the conflict review may take part in an overwrite. */
export function reviewableEntryOverwrite(entry: object): boolean {
  if ('movement' in entry) {
    const { movement } = entry;

    return Boolean(
      movement &&
      typeof movement === 'object' &&
      hasOnlyFields(entry, personalFields) &&
      hasOnlyFields(movement, movementFields),
    );
  }

  return hasOnlyFields(entry, householdFields);
}

export function entryWithoutRevision<T extends object>(entry: T | undefined) {
  if (!entry || !('movement' in entry)) {
    return entry;
  }

  const {
    revision: _revision,
    revisions: _revisions,
    ...fields
  } = entry as T & { revision?: number; revisions?: unknown };

  return fields;
}
