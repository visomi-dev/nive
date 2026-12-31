import { csvDelimiter, fileColumnMapping, maxImportFileBytes } from '@nive/finance';
import { z } from 'zod';

import { type ImportDocumentFormat, previewImportDocument, readImportDocument } from './import-document';
import { personalImportSkill } from './personal-import-skill';

export type AssistantImportDocument = {
  handle: string;
  format: ImportDocumentFormat;
  read: (options: { signal: AbortSignal; maxBytes: number }) => Promise<ArrayBuffer>;
};

const contentErrorCodes = new Set([
  'file_read_invalid',
  'file_encoding_invalid',
  'file_xml_invalid',
  'file_cfdi_invalid',
  'file_cfdi_allocations_limit',
  'file_table_invalid',
  'file_delimiter_ambiguous',
  'file_rows_limit',
  'statement_rows_limit',
  'file_mapping_invalid',
  'file_sheet_required',
]);

function untrusted(path: string) {
  return { provenance: 'possibly-imported-file' as const, paths: [path] };
}

async function readDocumentBytes(document: AssistantImportDocument, signal: AbortSignal) {
  try {
    const bytes = await document.read({ signal, maxBytes: maxImportFileBytes });

    return bytes;
  } catch {
    throw new Error('file_read_invalid');
  }
}

export function createAssistantImportTools(document: AssistantImportDocument, ownerRfc?: string | null) {
  const previewInput = z.strictObject({ document: z.literal(document.handle), delimiter: csvDelimiter.optional() });
  const readInput = previewInput.extend({
    sheet: z.string().min(1).max(31).optional(),
    mapping: fileColumnMapping.optional(),
  });

  async function run<T, Result extends object>(
    schema: z.ZodType<T>,
    input: unknown,
    signal: AbortSignal,
    operation: (bytes: ArrayBuffer, options: T) => Promise<Result>,
  ) {
    if (signal.aborted) {
      return { status: 'cancelled' } as const;
    }

    const parsed = schema.safeParse(input);

    if (!parsed.success) {
      return { error: 'invalid_input' } as const;
    }

    try {
      const bytes = await readDocumentBytes(document, signal);

      signal.throwIfAborted();

      const result = await operation(bytes, parsed.data);

      return signal.aborted ? ({ status: 'cancelled' } as const) : result;
    } catch (error) {
      if (signal.aborted) {
        return { status: 'cancelled' } as const;
      }

      const code = error instanceof Error ? error.message : '';

      return { error: contentErrorCodes.has(code) ? code : 'unavailable' };
    }
  }

  return [
    {
      name: 'preview_import_document',
      description: personalImportSkill.cloud.preview,
      input: previewInput,
      run: (input: unknown, { signal }: { signal: AbortSignal }) =>
        run(previewInput, input, signal, async (bytes, { delimiter }) => {
          const preview = await previewImportDocument(document.format, bytes, delimiter);

          return 'tables' in preview ? { ...preview, untrusted: untrusted('/tables') } : preview;
        }),
    },
    {
      name: 'read_import_document',
      description: personalImportSkill.cloud.read,
      input: readInput,
      run: (input: unknown, { signal }: { signal: AbortSignal }) =>
        run(readInput, input, signal, async (bytes, options) => {
          const result = await readImportDocument(document.format, bytes, { ...options, ownerRfc });

          return { ...result, untrusted: untrusted('/rows') };
        }),
    },
  ] as const;
}
