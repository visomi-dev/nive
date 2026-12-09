import { join } from 'node:path';

import {
  bootstrapPlanSchema,
  bootstrapSummary,
  changePlanSchema,
  changePlanSummary,
  importInput,
  importPlanSummary,
  reviewDetails,
  serializeBootstrap,
  serializeChangePlan,
  serializeImportPlan,
  type ReviewPlan,
} from '@nive/finance';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { financeFailure, financeInput } from './finance-errors';
import { writePrivateFile } from './vault-storage';
import { approveReviewedPlan, callVault, type CallPersonalVault } from './vault-socket';

export const bootstrapInput = z.strictObject({ plan: bootstrapPlanSchema, exportPlan: z.boolean().optional() });
export const applyPlanInput = z.strictObject({ plan: changePlanSchema, exportPlan: z.boolean().optional() });
export const prepareImportInput = importInput.safeExtend({ exportPlan: z.boolean().optional() });

type ApprovalClient = Pick<McpServer['server'], 'getClientCapabilities' | 'elicitInput'>;
export type McpRequest = { requestId: string | number; signal: AbortSignal };

export async function reviewMcpBootstrap(
  input: unknown,
  client: ApprovalClient,
  directory: string,
  request: McpRequest,
  apply: CallPersonalVault = callVault,
) {
  const parsed = bootstrapInput.safeParse(input);

  if (!parsed.success) {
    return { error: 'invalid_plan' };
  }

  return reviewMcpPlan({ kind: 'bootstrap', plan: parsed.data.plan }, parsed.data.exportPlan, {
    client,
    directory,
    request,
    apply,
  });
}

export async function reviewMcpChanges(
  input: unknown,
  client: ApprovalClient,
  directory: string,
  request: McpRequest,
  apply: CallPersonalVault = callVault,
) {
  try {
    const { plan, exportPlan } = financeInput(applyPlanInput, input);

    const result = await reviewMcpPlan({ kind: 'changes', plan }, exportPlan, { client, directory, request, apply });

    return result;
  } catch (error) {
    return financeFailure(error);
  }
}

export async function reviewMcpImport(
  input: unknown,
  client: ApprovalClient,
  directory: string,
  request: McpRequest,
  apply: CallPersonalVault = callVault,
) {
  try {
    const { exportPlan, ...batch } = financeInput(prepareImportInput, input);
    const prepared = await apply(directory, { kind: 'prepare-import', batch }, request.signal);

    if ('plan' in prepared) {
      const result = await reviewMcpPlan({ kind: 'import', plan: prepared.plan }, exportPlan, {
        client,
        directory,
        request,
        apply,
      });

      return result;
    }

    return prepared;
  } catch (error) {
    return financeFailure(error);
  }
}

type ReviewContext = {
  client: ApprovalClient;
  directory: string;
  request: McpRequest;
  apply: CallPersonalVault;
};

async function reviewMcpPlan(review: ReviewPlan, exportPlan: boolean | undefined, context: ReviewContext) {
  const { client, directory, request } = context;
  const bootstrap = review.kind === 'bootstrap';
  const form = client.getClientCapabilities()?.elicitation?.form;
  const command = bootstrap ? 'nive bootstrap --plan' : 'nive apply --plan';
  const { description, summary, contents } = planExport(review);

  if (exportPlan || (!form && !bootstrap)) {
    // The generated path is inside the owner's private runtime directory.
    const path = join(directory, `${description}-${crypto.randomUUID()}.json`);

    request.signal.throwIfAborted();

    await writePrivateFile(path, contents).catch(() => {
      throw new Error('plan_export_failed');
    });

    return { status: 'exported', summary, path, command: `${command} ${shellArgument(path)}` };
  }

  if (!form) {
    return {
      status: 'approval_required',
      summary,
      message: `This plan needs approval. Run ${command} <file.json> in a terminal or request an owner-only plan export.`,
    };
  }

  return elicitPlan(review, description, context);
}

function planExport(review: ReviewPlan) {
  switch (review.kind) {
    case 'bootstrap':
      return {
        description: 'bootstrap',
        summary: bootstrapSummary(review.plan),
        contents: serializeBootstrap(review.plan),
      };
    case 'import':
      return {
        description: 'import',
        summary: importPlanSummary(review.plan),
        contents: serializeImportPlan(review.plan),
      };
    case 'changes':
      return {
        description: 'change',
        summary: changePlanSummary(review.plan),
        contents: serializeChangePlan(review.plan),
      };
  }
}

async function elicitPlan(
  review: ReviewPlan,
  description: string,
  { client, directory, request, apply }: ReviewContext,
) {
  try {
    const { digest, listing, summary } = await reviewDetails(review);
    const answer = await client.elicitInput(
      {
        mode: 'form',
        message: `Apply this ${description} plan?\n${summary}\nSHA-256 ${digest}\n\n${listing.join('\n')}`,
        requestedSchema: { type: 'object', properties: {} },
      },
      { relatedRequestId: request.requestId, signal: request.signal, timeout: 5 * 60_000 },
    );

    if (request.signal.aborted) {
      return { status: 'cancelled' };
    }

    if (answer.action !== 'accept') {
      return { status: answer.action };
    }

    const result = await apply(
      directory,
      review.kind === 'bootstrap'
        ? { kind: 'bootstrap', plan: review.plan }
        : { kind: 'apply-plan', plan: review.plan },
      request.signal,
      async (notice) => approveReviewedPlan(notice, digest),
    );

    return result;
  } catch (error) {
    return request.signal.aborted ? { status: 'cancelled' } : financeFailure(error);
  }
}

function shellArgument(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
