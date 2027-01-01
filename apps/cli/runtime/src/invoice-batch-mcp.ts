import type { ElicitRequestFormParams } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import type { McpRequest, reviewMcpImport } from './bootstrap-mcp';
import { financeInput } from './finance-errors';
import {
  invoiceBatchFailure,
  invoiceReviewFields,
  invoiceReviewLines,
  selectInvoiceLinks,
} from './invoice-batch-review';
import { invoiceBatchCopy } from './invoice-batch-review-copy';
import { reviewInvoiceBatch, saveInvoiceBatch } from './invoice-batch-save';
import type { InvoiceOriginals } from './invoice-originals';
import type { CallPersonalVault } from './vault-socket';

const invoiceBatchInput = z.strictObject({ path: z.string().min(1).max(4096) });
const maxFormInvoices = 20;

export const invoiceBatchTool = {
  name: 'nive_sat_import',
  description: 'Review SAT invoices from a local folder or ZIP and link them to existing expenses after approval.',
  inputSchema: z.toJSONSchema(invoiceBatchInput),
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
} as const;

export async function importMcpInvoices(
  input: unknown,
  client: Parameters<typeof reviewMcpImport>[1],
  directory: string,
  request: McpRequest,
  { invoke, originals }: { invoke?: CallPersonalVault; originals?: InvoiceOriginals } = {},
) {
  const { signal } = request;

  try {
    signal.throwIfAborted();

    if (!client.getClientCapabilities()?.elicitation?.form) {
      throw new Error('sat_approval_unavailable');
    }

    const { path } = financeInput(invoiceBatchInput, input);
    const prepared = await reviewInvoiceBatch(path, { directory, signal, invoke, originals });
    const { review } = prepared;

    signal.throwIfAborted();

    if (review.proposals.length > maxFormInvoices) {
      return { status: 'terminal_required', command: `nive sat import '${path.replaceAll("'", "'\\''")}'` };
    }

    const fields = invoiceReviewFields(review.proposals);
    const requestedSchema: ElicitRequestFormParams['requestedSchema'] = {
      type: 'object',
      properties: Object.fromEntries(
        fields.map(({ key, label, choices }) => [
          key,
          { type: 'string', title: label, oneOf: choices.map(({ value, label: title }) => ({ const: value, title })) },
        ]),
      ),
      required: fields.map(({ key }) => key),
    };

    const message = [...invoiceReviewLines(review), invoiceBatchCopy().mcpConsent].join('\n');

    request.markImportedText?.();
    const answer = await client
      .elicitInput(
        { mode: 'form', message, requestedSchema },
        { relatedRequestId: request.requestId, signal, timeout: 5 * 60_000 },
      )
      .catch(() => {
        throw new Error('sat_approval_unavailable');
      });

    signal.throwIfAborted();

    if (answer.action !== 'accept') {
      return { status: answer.action };
    }

    const links = selectInvoiceLinks(review.proposals, answer.content ?? {});

    const { links: _links, ...result } = await saveInvoiceBatch(prepared, links, originals, request.reportBatch);

    return result;
  } catch (error) {
    return signal.aborted ? { status: 'cancelled' } : invoiceBatchFailure(error);
  }
}
