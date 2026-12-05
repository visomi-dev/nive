import { randomBytes } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  importInput,
  localWebOrigin,
  pairingLifetime,
  preparationInput,
  runtimeCall,
  summaryInput,
} from '@nive/finance';
import { z } from 'zod';

import { RuntimeInbox } from './inbox';
import { Broker } from './broker';
import { startLoopback } from './loopback';
import { accountOrigin } from './account-client';
import { AccountCredentials } from './account-credential';
import { bootstrapInput, reviewMcpBootstrap, reviewMcpChanges } from './bootstrap-mcp';
import { financeToolDefinitions, isFinanceTool, runFinanceTool } from './finance-mcp';
import { agentAvailable, startVaultSocket } from './vault-socket';

const toolCapabilities = new Map([
  ['nive_financial_summary', 'read-summary'],
  ['nive_prepare_movement', 'prepare-movement'],
  ['nive_prepare_import', 'prepare-import'],
]);
const tools = [
  ...financeToolDefinitions,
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
      'Queue up to 50 structured rows from the files the person shared for review in Nive. Never send files, paths, URLs or keys. Group rows by account and currency. Up to eight accounts. For a requested budget plan, categorize expenses and propose monthly per-category limits supported by the observed basisMonths. Use the same category on its underlying expenses. Exclude duplicate invoice evidence from the spending pattern. Use null for unknown fields and mark ambiguous rows needsReview. An invoice is not proof of payment. Use the attachment position as document and keep available row, sheet, page and transaction reference or CFDI UUID. Use positive exact minor-unit strings. Use empty budgets when none requested. Retry the identical payload with the same requestId. Only the person can approve in Nive.',
    inputSchema: z.toJSONSchema(importInput),
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'nive_financial_summary',
    description:
      'List personal accounts and balances, plus income and expenses for a selected month by currency. On an enrolled device, snapshot shows when the read-only copy was captured. Amounts are exact minor-unit strings.',
    inputSchema: z.toJSONSchema(summaryInput),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'nive_prepare_movement',
    description:
      'Queue an income, expense or transfer in Nive for human review. Never posts it. Use a UUID requestId and reuse it on retry. amountMinor is a positive exact minor-unit string.',
    inputSchema: z.toJSONSchema(preparationInput),
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

async function legacyPreview(directory: string, origin: string) {
  const testPort = process.env['NODE_ENV'] === 'test' ? process.env['TEST_LOCAL_AGENT_PORT'] : undefined;
  const port = testPort === undefined ? undefined : Number(testPort);

  if (testPort !== undefined && (!/^\d+$/.test(testPort) || Number(testPort) < 1024 || Number(testPort) > 65535)) {
    throw new Error('invalid_test_local_agent_port');
  }

  const path = join(directory, 'pairing-code');
  const code = randomBytes(32).toString('hex');
  let published = false;
  const broker = new Broker(code, () => {
    if (published) {
      void rm(path, { force: true }).catch(() => undefined);
    }
  });
  const { inbox, stop: stopListener } = await startLoopback(
    broker,
    origin,
    code,
    () => new RuntimeInbox(directory),
    port,
  );
  const temp = join(directory, randomBytes(12).toString('hex'));

  try {
    await writeFile(temp, `${code}\n`, { mode: 0o600, flag: 'wx' });

    await rename(temp, path);

    published = true;
  } catch (error) {
    await rm(temp, { force: true });

    stopListener();

    throw error;
  }

  const expires = setTimeout(() => broker.expirePairing(), pairingLifetime);

  return {
    broker,
    inbox,
    close: () => {
      clearTimeout(expires);
      broker.close();
      inbox.lock();
      stopListener();
      void rm(path, { force: true }).catch(() => undefined);
    },
  };
}

function toolResult(result: object) {
  return {
    isError: 'error' in result,
    structuredContent: result,
    content: [{ type: 'text' as const, text: JSON.stringify(result) }],
  };
}

async function main(): Promise<void> {
  delete process.env['DEBUG'];
  const origin = accountOrigin(process.env['NIVE_WEB_ORIGIN'] ?? 'http://localhost:8080');
  const directory = process.env['NIVE_RUNTIME_DIR'] ?? join(homedir(), '.nive-runtime');
  const credentials = await AccountCredentials.open(directory);
  const previewOrigin = localWebOrigin(origin);
  let preview: Awaited<ReturnType<typeof legacyPreview>> | undefined;
  let stopAgent: (() => void) | undefined;

  // Existing unsigned preview profiles can still use the local proposal inbox. Host their socket
  // in the same process so logging in later does not launch a competing agent for this directory.
  const stored = await credentials.read();
  const running = await agentAvailable(directory);

  if (previewOrigin && !stored && !running) {
    const stop = await startVaultSocket(directory, origin);

    stopAgent = stop;

    try {
      const started = await legacyPreview(directory, previewOrigin);

      preview = started;
    } catch (error) {
      stop();

      throw error;
    }
  }

  const { server } = new McpServer({ name: 'nive-personal', version: '0.1.0' }, { capabilities: { tools: {} } });
  const transport = new StdioServerTransport();
  let stopping = false;
  const close = () => {
    if (stopping) {
      return;
    }

    stopping = true;
    preview?.close();
    stopAgent?.();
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

    const capability = toolCapabilities.get(params.name);
    const call = runtimeCall.safeParse({ capability, input: params.arguments ?? {} });
    let result: Awaited<ReturnType<Broker['invoke']>> = { error: 'invalid' };

    if (call.success) {
      try {
        const signedIn = await credentials.read();

        if (!preview || signedIn) {
          return toolResult({ error: 'legacy_preview_only' });
        }

        const { inbox, broker } = preview;

        const invoked = await (inbox.enrolled() ? inbox.invoke(call.data) : broker.invoke(call.data));

        result = invoked;
      } catch {
        result = { error: 'unavailable' };
      }
    }

    return toolResult(result);
  });

  await server.connect(transport).catch(() => {
    close();

    throw new Error('stdio_unavailable');
  });
}

void main().catch(() => {
  process.stderr.write('Nive runtime could not start. Check the local origin, runtime directory and loopback port.\n');
  process.exitCode = 1;
});
