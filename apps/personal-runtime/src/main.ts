import { homedir } from 'node:os';
import { join } from 'node:path';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import { AccountCredentials } from './account-credential';
import {
  bootstrapInput,
  prepareImportInput,
  reviewMcpBootstrap,
  reviewMcpChanges,
  reviewMcpImport,
} from './bootstrap-mcp';
import { financeToolDefinitions, isFinanceTool, runFinanceTool } from './finance-mcp';
import { householdToolDefinitions, isHouseholdTool, runHouseholdTool } from './household-mcp';

const tools = [
  ...financeToolDefinitions,
  ...householdToolDefinitions,
  {
    name: 'nive_bootstrap',
    description:
      'Show the full initial finance plan and request human approval in the MCP client. Applies only to an empty personal ledger. For terminal review, set exportPlan only at the person’s request.',
    inputSchema: z.toJSONSchema(bootstrapInput),
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'nive_prepare_import',
    description:
      'Review up to 50 structured rows in the unlocked vault. Use an existing statement account ID or provide a complete new account. For a transfer, set category to null and include transfer.side (debit if money left the statement account, credit if it entered) and transfer.counterpartyAccountId. Include exact minor units, source references and any budgets with observed basis months. When available, include each row’s file.digest (SHA-256 of the original file) and file.position (row, plus sheet or page if applicable). Use needsReview and null for uncertain values. The owner reviews ambiguous rows and chooses post, skip, or an eligible link through MCP elicitation or a terminal plan file. Posting an invoice requires confirming settlement. Send only structured data. Retry the identical batch with the same requestId.',
    inputSchema: z.toJSONSchema(prepareImportInput),
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

function toolResult(result: object) {
  return {
    isError: 'error' in result,
    structuredContent: result,
    content: [{ type: 'text' as const, text: JSON.stringify(result) }],
  };
}

async function main(): Promise<void> {
  delete process.env['DEBUG'];
  const directory = process.env['NIVE_RUNTIME_DIR'] ?? join(homedir(), '.nive-runtime');

  await AccountCredentials.open(directory);

  const { server } = new McpServer({ name: 'nive-personal', version: '0.1.0' }, { capabilities: { tools: {} } });
  const transport = new StdioServerTransport();
  let stopping = false;
  const close = () => {
    if (stopping) {
      return;
    }

    stopping = true;
    void server.close().catch(() => undefined);
  };

  server.onclose = close;
  process.stdin.once('end', close);
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map(({ inputSchema, ...tool }) => ({ ...tool, inputSchema: { ...inputSchema, type: 'object' } })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, request) => {
    if (params.name === 'nive_bootstrap') {
      try {
        const result = await reviewMcpBootstrap(params.arguments, server, directory, request);

        return toolResult(result);
      } catch {
        return toolResult({ error: 'approval_unavailable' });
      }
    }

    if (params.name === 'nive_apply_plan') {
      const result = await reviewMcpChanges(params.arguments, server, directory, request);

      return toolResult(result);
    }

    if (isFinanceTool(params.name)) {
      const result = await runFinanceTool(params.name, params.arguments, directory, request.signal);

      return toolResult(result);
    }

    if (isHouseholdTool(params.name)) {
      const result = await runHouseholdTool(params.name, params.arguments, server, directory, request);

      return toolResult(result);
    }

    if (params.name === 'nive_prepare_import') {
      const result = await reviewMcpImport(params.arguments, server, directory, request);

      return toolResult(result);
    }

    return toolResult({ error: 'invalid' });
  });

  await server.connect(transport).catch(() => {
    close();

    throw new Error('stdio_unavailable');
  });
}

void main().catch(() => {
  process.stderr.write('Nive runtime could not start. Check the private runtime directory.\n');
  process.exitCode = 1;
});
