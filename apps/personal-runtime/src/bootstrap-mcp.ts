import { join } from 'node:path';

import {
  bootstrapDigest,
  bootstrapListing,
  bootstrapPlanSchema,
  bootstrapSummary,
  serializeBootstrap,
} from '@nive/finance';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { writePrivateFile } from './vault-storage';
import { callVault } from './vault-socket';

export const bootstrapInput = z.strictObject({ plan: bootstrapPlanSchema, exportPlan: z.boolean().optional() });

const bootstrapErrors = new Map([
  ['locked', 'Unlock the vault in a terminal with nive unlock.'],
  ['revoked', 'The runtime device was revoked. Use nive join to enroll again.'],
  ['not_enrolled', 'Use nive init or nive join in a terminal first.'],
  ['login_required', 'Sign in with nive login first.'],
  ['ledger_not_empty', 'Bootstrap requires an empty ledger.'],
  ['ledger_missing', 'The personal ledger has been deleted from this vault.'],
  ['plan_changed', 'Approve the updated plan before applying it.'],
  ['busy', 'The runtime is handling another request. Retry shortly.'],
  ['rotation_pending', 'Retry after the vault finishes rotating keys.'],
  ['sync_conflict', 'The vault changed during sync. Review the current ledger before retrying.'],
]);

export async function reviewMcpBootstrap(
  input: unknown,
  server: Pick<McpServer['server'], 'getClientCapabilities' | 'elicitInput'>,
  directory: string,
  request: { requestId: string | number; signal: AbortSignal },
  apply: typeof callVault = callVault,
) {
  const parsed = bootstrapInput.safeParse(input);

  if (!parsed.success) {
    return { error: 'invalid_plan' };
  }

  const { plan, exportPlan } = parsed.data;
  const summary = bootstrapSummary(plan);
  const command = 'nive bootstrap --plan <file.json>';

  if (exportPlan) {
    const path = join(directory, `bootstrap-${crypto.randomUUID()}.json`);

    request.signal.throwIfAborted();

    await writePrivateFile(path, serializeBootstrap(plan));

    return { status: 'exported', summary, path, command };
  }

  if (!server.getClientCapabilities()?.elicitation?.form) {
    return {
      status: 'approval_required',
      summary,
      message:
        'This plan needs approval. Run nive bootstrap --plan <file.json> in a terminal. I can write an owner-only plan file if you request export.',
    };
  }

  const digest = await bootstrapDigest(plan);
  const listing = bootstrapListing(plan).join('\n');
  const decision = await server.elicitInput(
    {
      mode: 'form',
      message: `Apply this bootstrap plan?\n${summary}\nSHA-256 ${digest}\n\n${listing}`,
      requestedSchema: { type: 'object', properties: {} },
    },
    { relatedRequestId: request.requestId, signal: request.signal, timeout: 5 * 60_000 },
  );

  if (decision.action !== 'accept' || request.signal.aborted) {
    return { status: request.signal.aborted ? 'cancelled' : decision.action };
  }

  try {
    const result = await apply(directory, { kind: 'bootstrap', plan, digest }, request.signal);

    return result;
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    const message = bootstrapErrors.get(code);

    if (message) {
      return { error: code, message };
    }

    return { error: 'unavailable' };
  }
}
