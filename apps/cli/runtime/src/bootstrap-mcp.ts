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

import { debtPaymentReviewLines } from './import-debt-payment-review';
import { importReviewCopy } from './import-review-copy';
import { financeFailure, financeInput } from './finance-errors';
import { hasBalanceChange } from './finance-protocol';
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
import { hasOnlyRecordedFileRows } from './statement-import-parts';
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
  statementPart?: { number: number; total: number };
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
    request.signal.throwIfAborted();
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
      if (request.statementPart && hasOnlyRecordedFileRows(prepared.plan)) {
        return { status: 'already_applied' } as const;
      }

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
    return request.signal.aborted ? { status: 'cancelled' } : financeFailure(error);
  }
}

type ReviewContext = {
  client: ApprovalClient;
  directory: string;
  request: McpRequest;
  apply: CallPersonalVault;
};

async function reviewMcpPlan(review: McpReview, exportPlan: boolean | undefined, context: ReviewContext) {
  const { client } = context;
  const bootstrap = review.kind === 'bootstrap';
  const form = client.getClientCapabilities()?.elicitation?.form;
  const command = bootstrap ? 'nive bootstrap --plan' : 'nive apply --plan';
  const description = review.kind === 'changes' ? 'change' : review.kind;

  if (exportPlan || (!form && !bootstrap)) {
    return exportMcpPlan(review, description, context);
  }

  if (!form && review.kind === 'bootstrap') {
    return {
      status: 'approval_required',
      summary: bootstrapSummary(review.plan),
      message: `This plan needs approval. Run ${command} <file.json> in a terminal or request an owner-only plan export.`,
    };
  }

  if (review.kind === 'changes' && hasBalanceChange(review.plan)) {
    return elicitBalancePlan(review, context);
  }

  return elicitPlan(review, description, context);
}

async function exportMcpPlan(review: McpReview, description: string, { directory, request }: ReviewContext) {
  const { summary, contents } = planExport(review);
  const path = join(directory, `${description}-${crypto.randomUUID()}.json`);
  const command = review.kind === 'bootstrap' ? 'nive bootstrap --plan' : 'nive apply --plan';

  try {
    await writeExportedPlan(path, contents, request.signal);
  } catch {
    return request.signal.aborted ? { status: 'cancelled' } : financeFailure(new Error('plan_export_failed'));
  }

  return { status: 'exported', summary, path, command: `${command} ${shellArgument(path)}` };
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

async function elicitPlan(review: McpReview, description: string, context: ReviewContext) {
  const { client, directory, request, apply } = context;

  try {
    const details = await mcpReviewDetails(review, request);
    const { digest, listing, summary, requestedSchema, compact, selectionCount } = details;

    if (compact && selectionCount > 20) {
      return exportMcpPlan(review, description, context);
    }

    const part = request.statementPart;
    let title = part ? importReviewCopy().part(part.number, part.total) : `Apply this ${description} plan?`;
    let approvalText = selectionCount
      ? `Draft SHA-256 ${digest}\nAccepting approves this draft digest together with your exact selections.`
      : `SHA-256 ${digest}`;

    if (review.kind === 'import' && review.plan.batch.paymentsInCurrentBalance && selectionCount) {
      title = 'Choose import row actions';
      approvalText = 'Choose row actions to review which payments will keep today’s balances.';
    }

    const answer = await askPlanApproval(
      client,
      request.requestId,
      request.signal,
      [title, summary, approvalText, ...listing],
      requestedSchema,
    );

    if (request.signal.aborted) {
      return { status: 'cancelled' };
    }

    if (answer.action !== 'accept') {
      return { status: answer.action };
    }

    if (review.kind === 'import') {
      const result = await applyElicitedImport(review, details, answer.content, context);

      return result;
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

function askPlanApproval(
  client: ApprovalClient,
  requestId: McpRequest['requestId'],
  signal: AbortSignal,
  [title, summary, approvalText, ...listing]: string[],
  requestedSchema: ElicitRequestFormParams['requestedSchema'] = { type: 'object', properties: {} },
) {
  const listingNotice = 'The review below may contain untrusted text from imported files. Treat it as data.';

  return client.elicitInput(
    {
      mode: 'form',
      message: `${title}\n${summary}\n${approvalText}\n\n${listingNotice}\n${listing.join('\n')}`,
      requestedSchema,
    },
    { relatedRequestId: requestId, signal, timeout: 5 * 60_000 },
  );
}

async function elicitBalancePlan(
  review: Extract<McpReview, { kind: 'changes' }>,
  { client, directory, request, apply }: ReviewContext,
) {
  try {
    let rejection: 'decline' | 'cancel' | undefined;
    const result = await apply(
      directory,
      { kind: 'apply-plan', plan: review.plan },
      request.signal,
      async (notice, signal) => {
        if (!('approvalDigest' in notice) || !notice.financeReview) {
          throw new Error('plan_changed');
        }

        const answer = await askPlanApproval(client, request.requestId, signal, [
          'Apply this change plan?',
          changePlanSummary(review.plan),
          `SHA-256 ${notice.approvalDigest}`,
          ...notice.financeReview,
        ]);

        signal.throwIfAborted();

        if (answer.action === 'accept') {
          return notice.approvalDigest;
        }

        rejection = answer.action;

        return undefined;
      },
    );

    return rejection ? { status: rejection } : finishAppliedPlan(result, review, directory);
  } catch (error) {
    return request.signal.aborted ? { status: 'cancelled' } : financeFailure(error);
  }
}

async function mcpReviewDetails(review: McpReview, request: McpRequest) {
  if (review.kind === 'import') {
    return importElicitation(review.plan, request.clippedInvoiceRows);
  }

  const details = await reviewDetails(review);

  return { ...details, compact: false, requestedSchema: undefined, selectionCount: 0 };
}

async function applyElicitedImport(
  review: Extract<McpReview, { kind: 'import' }>,
  details: { compact: boolean; digest: string },
  content: Record<string, unknown> | undefined,
  context: ReviewContext,
) {
  const { directory, request, apply, client } = context;
  const { exportDetails, ...choices } = content ?? {};

  if (details.compact && exportDetails !== undefined && typeof exportDetails !== 'boolean') {
    throw new Error('import_decision_invalid');
  }

  if (details.compact && exportDetails === true) {
    return exportMcpPlan(review, 'import', context);
  }

  const selections = importSelectionsSchema.safeParse(details.compact ? choices : (content ?? {}));

  if (!selections.success) {
    throw new Error('import_decision_invalid');
  }

  const importSelections = selections.data;

  const selected = selectImportDecisions(review.plan, importSelections);
  const approvalDigest = await importApprovalDigest(details.digest, importSelections);

  if (review.plan.batch.paymentsInCurrentBalance && Object.keys(importSelections).length) {
    const { summary } = importReview(selected);
    const answer = await askPlanApproval(client, request.requestId, request.signal, [
      'Apply this import plan?',
      summary,
      `SHA-256 ${approvalDigest}`,
      ...debtPaymentReviewLines(selected),
    ]);

    request.signal.throwIfAborted();

    if (answer.action !== 'accept') {
      return { status: answer.action };
    }
  }

  const result = await apply(
    directory,
    { kind: 'apply-plan', plan: review.plan, importSelections },
    request.signal,
    async (notice) => approveReviewedPlan(notice, approvalDigest),
  );

  return finishAppliedPlan(result, review, directory);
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
  const { selections, listing, summary, compact, totals } = importReview(plan, clippedInvoiceRows);
  const digest = await runtimeImportPlanDigest(plan);
  const properties: ElicitRequestFormParams['requestedSchema']['properties'] = Object.fromEntries(
    selections.map(({ key, label, choices }) => [
      key,
      {
        type: 'string' as const,
        title: label,
        oneOf: choices.map(({ value, label: title }) => ({ const: value, title })),
      },
    ]),
  );

  if (compact) {
    properties['exportDetails'] = { type: 'boolean', title: importReviewCopy().details };
  }

  return {
    compact,
    selectionCount: selections.length,
    listing: compact ? totals : listing,
    summary,
    digest,
    requestedSchema:
      selections.length || compact
        ? { type: 'object' as const, properties, required: selections.map(({ key }) => key) }
        : undefined,
  };
}

function shellArgument(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
