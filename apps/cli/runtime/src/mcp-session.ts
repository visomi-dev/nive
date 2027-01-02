import { personalImportSkill } from '@nive/backend-assistant-import';

// Older ledger records do not retain field-level provenance. Treat free text that can
// come from an import, including text in derived views, as potentially imported.
const fileTextFields = new Set([
  'accountName',
  'aliases',
  'identifications',
  'bankReferences',
  'category',
  'cells',
  'headers',
  'description',
  'destination',
  'cfdiReferences',
  'explanation',
  'fileName',
  'goalName',
  'group',
  'label',
  'merchant',
  'name',
  'note',
  'reference',
  'sheet',
  'sourceSheet',
  'operationReference',
  'from',
  'to',
  'unit',
]);

export const importedTextGuidance = personalImportSkill.mcp.importedTextGuidance;

function textPaths(value: unknown, path = '', fromFile = false): string[] {
  if (typeof value === 'string') {
    return value && fromFile ? [path] : [];
  }

  if (!value || typeof value !== 'object') {
    return [];
  }

  const importReview = 'status' in value && value.status === 'needs_review';
  const conflictReview = 'status' in value && value.status === 'change_conflict';
  const markedNotice = 'untrusted' in value && value.untrusted === true;
  const reviewMessage = importReview || (markedNotice && path.startsWith('/notices/'));

  return Object.entries(value).flatMap(([key, entry]: [string, unknown]) => {
    const segment = key.replaceAll('~', '~0').replaceAll('/', '~1');
    const accountLabel = key === 'account' && typeof entry === 'string';

    const reviewText = (conflictReview && key === 'review') || (key === 'message' && reviewMessage);

    return textPaths(entry, `${path}/${segment}`, fromFile || accountLabel || fileTextFields.has(key) || reviewText);
  });
}

export class McpSession {
  private exposed = false;
  private tail = Promise.resolve();

  run<T extends object>(
    signal: AbortSignal,
    request: (requiresApproval: boolean, markImportedText: () => void) => Promise<T>,
  ): Promise<T & { untrusted?: { provenance: 'possibly-imported-file'; paths: string[] } }> {
    const operation = this.tail.then(async () => {
      signal.throwIfAborted();

      const result = await request(this.exposed, () => {
        this.exposed = true;
      });
      const paths = textPaths(result);

      if (!paths.length) {
        return result;
      }

      this.exposed = true;

      return { ...result, untrusted: { provenance: 'possibly-imported-file' as const, paths } };
    });

    // A queued write sees the provenance of every earlier response, even when calls overlap.
    this.tail = operation.then(
      () => undefined,
      () => undefined,
    );

    return operation;
  }
}
