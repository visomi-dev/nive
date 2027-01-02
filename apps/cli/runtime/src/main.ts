import { personalImportSkill } from '@nive/backend-assistant-import';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import packageJson from '../package.json' with { type: 'json' };

import { accountOrigin } from './account-client';
import { AccountCredentials } from './account-credential';
import { privatePathTimeoutMessage, runtimeDirectory } from './private-path';
import { startAgent } from './start-agent';
import {
  bootstrapInput,
  prepareImportInput,
  reviewMcpBootstrap,
  reviewMcpChanges,
  reviewMcpImport,
  type McpRequest,
} from './bootstrap-mcp';
import { fileImportToolDefinitions, importMcpFiles, previewMcpFile, setMcpOwnerRfc } from './file-import-mcp';
import { importMcpInvoices, invoiceBatchTool } from './invoice-batch-mcp';
import {
  financeToolDefinitions,
  isFinanceTool,
  isReviewedFinanceTool,
  reviewFinanceTool,
  runFinanceTool,
} from './finance-mcp';
import { changeToolDefinitions, isChangeTool, runChangesTool } from './changes-client';
import { financeErrors } from './finance-errors';
import { incompleteInvitation } from './household-invite-protocol';
import { householdToolDefinitions, isHouseholdTool, runHouseholdTool } from './household-mcp';
import { mcpAppToolMetadata, registerMcpApps } from './mcp-apps';
import { isMerchantTool, merchantToolDefinitions, runMerchantTool } from './merchant-mcp';
import { importedTextGuidance, McpSession } from './mcp-session';
import { NoticeTransport } from './notice-transport';
import { isPaymentReminderTool, paymentReminderTools, runPaymentReminderTool } from './payment-reminder-mcp';
import { runtimeErrorOutcome, runtimeResultOutcome, toolActivity } from './runtime-telemetry';
import { isVaultTool, runVaultTool, vaultToolDefinitions } from './vault-mcp';
import type { ReportedNotice } from './vault-outbox';
import { callVault, type CallPersonalVault, type ReportBatch } from './vault-socket';

const tools = [
  ...changeToolDefinitions,
  ...paymentReminderTools,
  ...financeToolDefinitions,
  ...fileImportToolDefinitions,
  invoiceBatchTool,
  ...householdToolDefinitions,
  ...merchantToolDefinitions,
  ...vaultToolDefinitions,
  {
    name: 'nive_bootstrap',
    description:
      'Show the full initial finance plan and request human approval in the MCP client. Applies only to an empty personal ledger. For terminal review, set exportPlan only at the person’s request.',
    inputSchema: z.toJSONSchema(bootstrapInput),
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'nive_prepare_import',
    description: personalImportSkill.mcp.prepareImport,
    inputSchema: z.toJSONSchema(prepareImportInput),
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

function toolResult(result: object) {
  const content = [{ type: 'text' as const, text: JSON.stringify(result) }];

  // The invitation link appears once in the tool result, including for clients that only display text.
  if ('status' in result && result.status === 'invitation-created') {
    return { content };
  }

  return {
    isError:
      'error' in result ||
      ('status' in result && typeof result.status === 'string' && incompleteInvitation(result.status)),
    structuredContent: result,
    content,
  };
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
    return reviewMcpBootstrap(input, server, directory, request, invoke).catch(() => ({
      error: 'approval_unavailable',
    }));
  }

  if (isReviewedFinanceTool(name)) {
    return reviewFinanceTool(name, input, { client: server, directory, request, invoke });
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

  if (isPaymentReminderTool(name)) {
    return runPaymentReminderTool(name, input, {
      client: server,
      directory,
      request,
      invoke: (path, command, signal) => callVault(path, command, signal, undefined, request.reportBatch),
    });
  }

  if (name === 'nive_preview_file') {
    return previewMcpFile(input, server, request);
  }

  if (name === 'nive_import_file') {
    return importMcpFiles(input, server, directory, request, invoke);
  }

  if (name === 'nive_set_owner_rfc') {
    return setMcpOwnerRfc(input, server, directory, request, invoke);
  }

  if (name === 'nive_prepare_import') {
    return reviewMcpImport(input, server, directory, request, invoke);
  }

  return { error: 'invalid' };
}

function dispatchTool(
  params: z.infer<typeof CallToolRequestSchema>['params'],
  server: McpServer['server'],
  directory: string,
  request: McpRequest,
) {
  if (isVaultTool(params.name)) {
    return runVaultTool(params.name, params.arguments, server, directory, request);
  }

  if (isChangeTool(params.name)) {
    return runChangesTool(params.name, params.arguments, server, directory, request);
  }

  if (params.name === invoiceBatchTool.name) {
    return importMcpInvoices(params.arguments, server, directory, request);
  }

  const handle = isMerchantTool(params.name) ? runMerchantTool : runTool;

  return handle(params, server, directory, request);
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
    const notices = new Map<string, Pick<ReportedNotice, 'code' | 'message'>>();
    const acknowledgments: (() => Promise<void>)[] = [];
    const reportBatch: ReportBatch = async (pending, acknowledge) => {
      const ids: string[] = [];

      for (const { id, code, message } of pending) {
        if (!notices.has(id)) {
          notices.set(id, { code, message });
          ids.push(id);
        }
      }

      if (ids.length) {
        acknowledgments.push(() => acknowledge(ids, lifetime.signal));
      }
    };

    try {
      await transport.waitForAcknowledgments();

      const result = await session.run(request.signal, async (requiresApproval, markImportedText) => {
        const context = { ...request, requiresApproval, markImportedText, reportBatch };
        const value = await dispatchTool(params, server, directory, context);

        return notices.size
          ? {
              ...value,
              notices: [...notices].map(([id, { code, message }]) => ({
                id,
                code,
                message: message ?? financeErrors.get(code),
              })),
            }
          : value;
      });
      const response = toolResult(result);

      transport.trackReply(request.requestId, acknowledgments);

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

void main().catch((error: unknown) => {
  const message =
    error instanceof Error && error.message === 'private_path_timeout'
      ? privatePathTimeoutMessage
      : 'Nive runtime could not start. Check the private runtime directory.';

  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
