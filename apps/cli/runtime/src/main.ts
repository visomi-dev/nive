import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type JSONRPCMessage,
  type RequestId,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import packageJson from '../package.json' with { type: 'json' };

import { accountOrigin } from './account-client';
import { AccountCredentials } from './account-credential';
import { runtimeDirectory } from './private-path';
import { startAgent } from './start-agent';
import {
  bootstrapInput,
  prepareImportInput,
  reviewMcpBootstrap,
  reviewMcpChanges,
  reviewMcpImport,
  type McpRequest,
} from './bootstrap-mcp';
import { financeToolDefinitions, isFinanceTool, runFinanceTool } from './finance-mcp';
import { financeErrors } from './finance-errors';
import { householdToolDefinitions, isHouseholdTool, runHouseholdTool } from './household-mcp';
import { mcpAppToolMetadata, registerMcpApps } from './mcp-apps';
import { importedTextGuidance, McpSession } from './mcp-session';
import { runtimeErrorOutcome, runtimeResultOutcome, toolActivity } from './runtime-telemetry';
import type { BatchNoticeCode } from './vault-outbox';
import { callVault, type CallPersonalVault } from './vault-socket';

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

class NoticeTransport extends StdioServerTransport {
  private readonly acknowledgments = new Map<RequestId, () => Promise<unknown>>();

  acknowledgeAfterWrite(id: RequestId, signal: AbortSignal, acknowledge: () => Promise<unknown>) {
    signal.throwIfAborted();
    this.acknowledgments.set(id, acknowledge);
    signal.addEventListener('abort', () => this.acknowledgments.delete(id), { once: true });
  }

  override async send(message: JSONRPCMessage) {
    if (('result' in message || 'error' in message) && message.id !== undefined) {
      const acknowledge = this.acknowledgments.get(message.id);

      this.acknowledgments.delete(message.id);

      if (acknowledge && 'result' in message) {
        // The SDK's stdio send can resolve while the reply is still buffered.
        await new Promise<void>((resolve, reject) => {
          process.stdout.write(serializeMessage(message), (error) => (error ? reject(error) : resolve()));
        });

        await acknowledge();

        return;
      }
    }

    await super.send(message);
  }
}

async function runTool(
  { name, arguments: input }: z.infer<typeof CallToolRequestSchema>['params'],
  server: McpServer['server'],
  directory: string,
  request: McpRequest,
) {
  const invoke: CallPersonalVault = (path, command, signal, onNotice) => {
    if (request.requiresApproval && command.kind === 'finance-write') {
      command.requireApproval = true;
    }

    return callVault(path, command, signal, onNotice, request.reportBatch);
  };

  if (name === 'nive_bootstrap') {
    try {
      const result = await reviewMcpBootstrap(input, server, directory, request, invoke);

      return result;
    } catch {
      return { error: 'approval_unavailable' };
    }
  }

  if (name === 'nive_apply_plan') {
    return reviewMcpChanges(input, server, directory, request, invoke);
  }

  if (isFinanceTool(name)) {
    const result = await runFinanceTool(name, input, directory, request.signal, invoke);

    if (
      request.requiresApproval &&
      'status' in result &&
      result.status === 'approval_required' &&
      'plan' in result &&
      result.plan
    ) {
      return reviewMcpChanges({ plan: result.plan }, server, directory, request, invoke);
    }

    return result;
  }

  if (isHouseholdTool(name)) {
    return runHouseholdTool(name, input, server, directory, request);
  }

  if (name === 'nive_prepare_import') {
    return reviewMcpImport(input, server, directory, request, invoke);
  }

  return { error: 'invalid' };
}

async function main(): Promise<void> {
  delete process.env['DEBUG'];
  const directory = runtimeDirectory();

  const credentials = await AccountCredentials.open(directory);

  const app = new McpServer(
    { name: 'nive-personal', version: packageJson.version },
    {
      capabilities: { tools: {} },
      instructions:
        'During onboarding, after the person approves their personal plan, ask whether they have expenses they want to organize with their family. If yes, direct them to finish household setup in the web vault.',
    },
  );
  const { server } = app;

  registerMcpApps(app);

  const session = new McpSession();
  const transport = new NoticeTransport();
  const lifetime = new AbortController();
  let stopping = false;
  const close = () => {
    if (stopping) {
      return;
    }

    stopping = true;
    lifetime.abort();
    void server.close().catch(() => undefined);
  };

  server.onclose = close;
  process.stdin.once('end', close);
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map(({ description, inputSchema, ...tool }) => ({
      ...tool,
      ...mcpAppToolMetadata(tool.name),
      description: `${description} ${importedTextGuidance}`,
      inputSchema: { ...inputSchema, type: 'object' },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, request) => {
    const finish = toolActivity(directory, params.name);
    const notices = new Map<BatchNoticeCode, () => Promise<void>>();

    try {
      const result = await session.run(request.signal, async (requiresApproval, markImportedText) => {
        const value = await runTool(params, server, directory, {
          ...request,
          requiresApproval,
          markImportedText,
          reportBatch: async (code, acknowledge) => {
            notices.set(code, acknowledge);
          },
        });

        return notices.size
          ? { ...value, notices: [...notices.keys()].map((code) => ({ code, message: financeErrors.get(code) })) }
          : value;
      });
      const response = toolResult(result);

      if (notices.size) {
        transport.acknowledgeAfterWrite(request.requestId, request.signal, () =>
          Promise.allSettled([...notices.values()].map((acknowledge) => acknowledge())),
        );
      }

      finish?.(runtimeResultOutcome(result, request.signal));

      return response;
    } catch (error) {
      finish?.(runtimeErrorOutcome(error, request.signal));

      throw error;
    }
  });

  await server.connect(transport).catch(() => {
    close();

    throw new Error('stdio_unavailable');
  });

  if (process.versions.electron) {
    void credentials
      .read()
      .then((stored) => {
        if (stored && !lifetime.signal.aborted) {
          const origin = accountOrigin(process.env['NIVE_WEB_ORIGIN'] ?? stored.credential.origin);

          return startAgent(directory, origin, lifetime.signal);
        }

        return undefined;
      })
      .catch(() => undefined);
  }
}

void main().catch(() => {
  process.stderr.write('Nive runtime could not start. Check the private runtime directory.\n');
  process.exitCode = 1;
});
