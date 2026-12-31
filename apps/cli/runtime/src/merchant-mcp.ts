import { merchantChange, merchantWritesEnabled } from '@nive/finance';
import type { CallToolRequest } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { McpRequest } from './bootstrap-mcp';
import { financeFailure, financeInput } from './finance-errors';
import {
  getMerchantSelection,
  listMerchantSelection,
  reviewMerchantSelection,
  type MerchantCommand,
} from './merchant-protocol';
import { callMerchant } from './merchant-client';
import { merchantCopy } from './merchant-copy';
import type { OnNotice } from './vault-review';

const scope = z.uuid().optional();

function tool<T extends { scopeId?: string }>(
  schema: z.ZodType<T>,
  description: string,
  readOnlyHint: boolean,
  command: (input: T) => MerchantCommand,
) {
  return {
    definition: {
      description,
      inputSchema: z.toJSONSchema(schema),
      annotations: { readOnlyHint, destructiveHint: !readOnlyHint, idempotentHint: true, openWorldHint: false },
    },
    select: (raw: unknown) => {
      const input = financeInput(schema, raw);

      return { scopeId: input.scopeId, command: command(input) };
    },
  };
}

const operations = merchantChange.options;
const writeFields = { scopeId: scope, requestId: z.uuid() };
const definitions = new Map(
  Object.entries({
    nive_list_merchants: tool(
      listMerchantSelection.extend({ scopeId: scope }),
      merchantCopy.tools.list,
      true,
      ({ scopeId: _scope, ...read }) => ({ kind: 'merchant-read', read: { query: 'list', ...read } }),
    ),
    nive_get_merchant: tool(
      getMerchantSelection.extend({ scopeId: scope }),
      merchantCopy.tools.show,
      true,
      ({ scopeId: _scope, ...read }) => ({ kind: 'merchant-read', read: { query: 'show', ...read } }),
    ),
    nive_review_merchant_matches: tool(
      reviewMerchantSelection.extend({ scopeId: scope }),
      merchantCopy.tools.review,
      true,
      ({ scopeId: _scope, ...read }) => ({ kind: 'merchant-read', read: { query: 'suggestions', ...read } }),
    ),
    nive_create_merchant: tool(
      operations[0].omit({ kind: true }).extend(writeFields),
      merchantCopy.tools.add,
      false,
      ({ requestId, value }) => ({ kind: 'merchant-write', requestId, change: { kind: 'add', value } }),
    ),
    nive_edit_merchant: tool(
      operations[1].omit({ kind: true }).extend(writeFields),
      merchantCopy.tools.edit,
      false,
      ({ requestId, merchantId, changes }) => ({
        kind: 'merchant-write',
        requestId,
        change: { kind: 'edit', merchantId, changes },
      }),
    ),
    nive_archive_merchant: tool(
      operations[2].omit({ kind: true }).extend(writeFields),
      merchantCopy.tools.archive,
      false,
      ({ requestId, merchantId }) => ({ kind: 'merchant-write', requestId, change: { kind: 'archive', merchantId } }),
    ),
    nive_restore_merchant: tool(
      operations[3].omit({ kind: true }).extend(writeFields),
      merchantCopy.tools.restore,
      false,
      ({ requestId, merchantId }) => ({ kind: 'merchant-write', requestId, change: { kind: 'restore', merchantId } }),
    ),
    nive_merge_merchants: tool(
      operations[4].omit({ kind: true }).extend(writeFields),
      merchantCopy.tools.merge,
      false,
      ({ requestId, merchantId, intoMerchantId }) => ({
        kind: 'merchant-write',
        requestId,
        change: { kind: 'merge', merchantId, intoMerchantId },
      }),
    ),
    nive_link_expense_merchant: tool(
      z.strictObject({ ...writeFields, expenseId: z.uuid(), merchantId: z.uuid() }),
      merchantCopy.tools.link,
      false,
      ({ requestId, expenseId, merchantId }) => ({
        kind: 'merchant-write',
        requestId,
        change: { kind: 'link', links: [{ expenseId, merchantId }] },
      }),
    ),
    nive_unlink_expense_merchant: tool(
      z.strictObject({ ...writeFields, expenseId: z.uuid() }),
      merchantCopy.tools.unlink,
      false,
      ({ requestId, expenseId }) => ({
        kind: 'merchant-write',
        requestId,
        change: { kind: 'link', links: [{ expenseId, merchantId: null }] },
      }),
    ),
    nive_apply_merchant_matches: tool(
      operations[5].omit({ kind: true }).extend(writeFields),
      merchantCopy.tools.apply,
      false,
      ({ requestId, links }) => ({
        kind: 'merchant-write',
        requestId,
        change: { kind: 'link', links },
        requireApproval: true,
      }),
    ),
  }),
);

export const merchantToolDefinitions = [...definitions]
  .filter(([, { definition }]) => merchantWritesEnabled || definition.annotations.readOnlyHint)
  .map(([name, { definition }]) => ({ name, ...definition }));

export const isMerchantTool = (name: string) => definitions.has(name);

export async function runMerchantTool(
  { name, arguments: raw }: CallToolRequest['params'],
  client: Pick<McpServer['server'], 'getClientCapabilities' | 'elicitInput'>,
  directory: string,
  request: McpRequest,
) {
  const selected = definitions.get(name);

  if (!selected) {
    return { error: 'invalid' };
  }

  if (!merchantWritesEnabled && !selected.definition.annotations.readOnlyHint) {
    return financeFailure(new Error('merchant_write_unavailable'));
  }

  try {
    const { scopeId, command } = selected.select(raw);

    if (command.kind === 'merchant-write' && request.requiresApproval) {
      command.requireApproval = true;
    }

    const approve: OnNotice = async (notice, lifetime) => {
      if (!('approvalDigest' in notice) || !notice.financeReview) {
        throw new Error('plan_changed');
      }

      if (!client.getClientCapabilities()?.elicitation?.form) {
        throw new Error('approval_required');
      }

      const answer = await client.elicitInput(
        {
          mode: 'form',
          message: [merchantCopy.approval, 'Review text may contain imported data.', ...notice.financeReview].join(
            '\n',
          ),
          requestedSchema: { type: 'object', properties: {} },
        },
        { relatedRequestId: request.requestId, signal: lifetime, timeout: 5 * 60_000 },
      );

      return answer.action === 'accept' ? notice.approvalDigest : undefined;
    };

    return callMerchant(directory, { scopeId, command }, request.signal, approve, request.reportBatch).catch(
      financeFailure,
    );
  } catch (error) {
    return financeFailure(error);
  }
}
