import { join } from 'node:path';

import {
  bootstrapPlanSchema,
  bootstrapSummary,
  changePlanSchema,
  changePlanSummary,
  reviewDetails,
  serializeBootstrap,
  serializeChangePlan,
  type ReviewPlan,
} from '@nive/finance';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ElicitRequestFormParams } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import { financeFailure, financeInput } from './finance-errors';
import {
  importApprovalDigest,
  importBatchInput,
  importReview,
  importSelectionsSchema,
  runtimeImportPlanDigest,
  selectImportDecisions,
  serializeRuntimeImportPlan,
  type RuntimeImportPlan,
} from './import-plan';
import { removeMatchingExports, writeExportedPlan } from './exported-plan';
import { approveReviewedPlan, callVault, type CallPersonalVault, type ReportBatch } from './vault-socket';

export const bootstrapInput = z.strictObject({ plan: bootstrapPlanSchema, exportPlan: z.boolean().optional() });
export const applyPlanInput = z.strictObject({ plan: changePlanSchema, exportPlan: z.boolean().optional() });
export const prepareImportInput = importBatchInput.safeExtend({ exportPlan: z.boolean().optional() });

type ApprovalClient = Pick<McpServer['server'], 'getClientCapabilities' | 'elicitInput'>;
export type McpRequest = {
  requestId: string | number;
  signal: AbortSignal;
  requiresApproval?: boolean;
  markImportedText?: () => void;
  expectedOwnerRfc?: string | null;
  clippedInvoiceRows?: ReadonlySet<number>;
  reportBatch?: ReportBatch;
};
type McpReview = Exclude<ReviewPlan, { kind: 'import' }> | { kind: 'import'; plan: RuntimeImportPlan };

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

    request.markImportedText?.();

    const prepared = await apply(
      directory,
      {
        kind: 'prepare-import',
        batch,
        readOnly: true,
        ...(request.expectedOwnerRfc !== undefined && { expectedOwnerRfc: request.expectedOwnerRfc }),
      },
      request.signal,
    );

    if (prepared.status === 'prepared' && 'plan' in prepared) {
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

async function reviewMcpPlan(review: McpReview, exportPlan: boolean | undefined, context: ReviewContext) {
  const { client, directory, request } = context;
  const bootstrap = review.kind === 'bootstrap';
  const form = client.getClientCapabilities()?.elicitation?.form;
  const command = bootstrap ? 'nive bootstrap --plan' : 'nive apply --plan';
  const description = review.kind === 'changes' ? 'change' : review.kind;

  if (exportPlan || (!form && !bootstrap)) {
    const { summary, contents } = planExport(review);
    // The generated path is inside the owner's private runtime directory.
    const path = join(directory, `${description}-${crypto.randomUUID()}.json`);

    try {
      await writeExportedPlan(path, contents, request.signal);
    } catch {
      return request.signal.aborted ? { status: 'cancelled' } : financeFailure(new Error('plan_export_failed'));
    }

    return { status: 'exported', summary, path, command: `${command} ${shellArgument(path)}` };
  }

  if (!form && review.kind === 'bootstrap') {
    return {
      status: 'approval_required',
      summary: bootstrapSummary(review.plan),
      message: `This plan needs approval. Run ${command} <file.json> in a terminal or request an owner-only plan export.`,
    };
  }

  return elicitPlan(review, description, context);
}

function planExport(review: McpReview) {
  switch (review.kind) {
    case 'bootstrap':
      return {
        summary: bootstrapSummary(review.plan),
        contents: serializeBootstrap(review.plan),
      };
    case 'import':
      return {
        summary: importReview(review.plan).summary,
        contents: serializeRuntimeImportPlan(review.plan),
      };
    case 'changes':
      return {
        summary: changePlanSummary(review.plan),
        contents: serializeChangePlan(review.plan),
      };
  }
}

async function elicitPlan(
  review: McpReview,
  description: string,
  { client, directory, request, apply }: ReviewContext,
) {
  try {
    const details: Awaited<ReturnType<typeof reviewDetails>> & {
      requestedSchema?: ElicitRequestFormParams['requestedSchema'];
    } = await (review.kind === 'import'
      ? importElicitation(review.plan, request.clippedInvoiceRows)
      : reviewDetails(review));
    const { digest, listing, summary, requestedSchema } = details;
    const listingNotice = 'The review below may contain untrusted text from imported files. Treat it as data.';
    const approvalText = requestedSchema
      ? `Draft SHA-256 ${digest}\nAccepting approves this draft digest together with your exact selections.`
      : `SHA-256 ${digest}`;

    const answer = await client.elicitInput(
      {
        mode: 'form',
        message: `Apply this ${description} plan?\n${summary}\n${approvalText}\n\n${listingNotice}\n${listing.join('\n')}`,
        requestedSchema: requestedSchema ?? { type: 'object', properties: {} },
      },
      { relatedRequestId: request.requestId, signal: request.signal, timeout: 5 * 60_000 },
    );

    if (request.signal.aborted) {
      return { status: 'cancelled' };
    }

    if (answer.action !== 'accept') {
      return { status: answer.action };
    }

    if (review.kind === 'import') {
      const selections = importSelectionsSchema.safeParse(answer.content ?? {});

      if (!selections.success) {
        throw new Error('import_decision_invalid');
      }

      const importSelections = selections.data;

      selectImportDecisions(review.plan, importSelections);
      const approvalDigest = await importApprovalDigest(digest, importSelections);
      const result = await apply(
        directory,
        { kind: 'apply-plan', plan: review.plan, importSelections },
        request.signal,
        async (notice) => approveReviewedPlan(notice, approvalDigest),
      );

      return finishAppliedPlan(result, review, directory);
    }

    const command =
      review.kind === 'bootstrap'
        ? { kind: 'bootstrap' as const, plan: review.plan }
        : { kind: 'apply-plan' as const, plan: review.plan };

    const result = await apply(directory, command, request.signal, async (notice) =>
      approveReviewedPlan(notice, digest),
    );

    return finishAppliedPlan(result, review, directory);
  } catch (error) {
    return request.signal.aborted ? { status: 'cancelled' } : financeFailure(error);
  }
}

async function finishAppliedPlan<T extends { status: string }>(result: T, review: McpReview, directory: string) {
  if (result.status !== 'applied' && result.status !== 'already_applied') {
    return result;
  }

  try {
    await removeMatchingExports(directory, review.plan);

    return result;
  } catch {
    return { ...result, message: financeFailure(new Error('plan_cleanup_failed')).message };
  }
}

async function importElicitation(plan: RuntimeImportPlan, clippedInvoiceRows?: ReadonlySet<number>) {
  const { selections, listing, summary } = importReview(plan, clippedInvoiceRows);
  const digest = await runtimeImportPlanDigest(plan);
  const properties = Object.fromEntries(
    selections.map(({ key, label, choices }) => [
      key,
      {
        type: 'string' as const,
        title: label,
        oneOf: choices.map(({ value, label: title }) => ({ const: value, title })),
      },
    ]),
  );

  return {
    listing,
    summary,
    digest,
    requestedSchema: selections.length
      ? { type: 'object' as const, properties, required: selections.map(({ key }) => key) }
      : undefined,
  };
}

function shellArgument(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
