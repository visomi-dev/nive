import { changePlanSummary, safeTerminalText, serializeChangePlan, type ChangePlan } from '@nive/finance';

import { financeUsage, parseFinanceArgs, type ParsedCommand } from './finance-cli-args';
import { runtimeErrorOutcome, runtimeResultOutcome } from './runtime-telemetry';
import { runShareCommand } from './finance-cli-transactions';
import { formatFinanceData } from './finance-cli-views';
import { financeFailure, financeInput, householdShareFailure, InvalidFinanceInput } from './finance-errors';
import { financePlan, hasBalanceChange } from './finance-protocol';
import { importBatchInput, importReview, serializeRuntimeImportPlan, type RuntimeImportPlan } from './import-plan';
import { requireTerminal, reviewInTerminal, reviewLinesInTerminal, reviewTerminal } from './terminal';
import { readPlan, reportCliBatchNotice, reviewVaultPlan } from './vault-cli';
import { approveReviewedPlan, callVault, ReportedBatchNotice } from './vault-socket';
import { readPlanForApply, unwrapExportedPlan, writeExportedPlan } from './exported-plan';

import type { RuntimeOutcome } from '@visomi-stack/web-shared-observability';

export { financeCommands, financeUsage, parseFinanceArgs } from './finance-cli-args';

type Result = Awaited<ReturnType<typeof callVault>> | { status: 'exported'; path: string; summary: string };

const terminalStatuses = new Map([
  ['already_applied', 'This import is already in the vault.'],
  ['applied', 'Import applied.'],
  ['declined', 'Plan declined.'],
]);

export function formatFinanceResult(result: Result, json: boolean): string {
  if (json) {
    return JSON.stringify(result);
  }

  if ('path' in result) {
    return `Plan saved to ${safeTerminalText(result.path)}. Review with nive apply --plan.`;
  }

  if ('unresolved' in result) {
    return [
      result.message,
      ...result.unresolved.map(({ group, account, rows }) =>
        [`Group ${group}`, account && 'destination account', rows.length && `rows ${rows.join(', ')}`]
          .filter(Boolean)
          .join(' · '),
      ),
    ].join('\n');
  }

  if (!('data' in result)) {
    return terminalStatuses.get(result.status) ?? 'Plan requires approval.';
  }

  return formatFinanceData(result.data);
}

async function applyPlan(directory: string, plan: ChangePlan | RuntimeImportPlan, signal: AbortSignal, json: boolean) {
  requireTerminal();

  const output = json ? process.stderr : process.stdout;

  if ('batch' in plan) {
    const approved = await reviewInTerminal({ kind: 'import', plan }, reviewTerminal(signal, output));

    if (!approved) {
      return { status: 'declined' };
    }

    return callVault(
      directory,
      { kind: 'apply-plan', plan: approved.draft, importSelections: approved.selections },
      signal,
      async (notice) => approveReviewedPlan(notice, approved.digest),
      reportCliBatchNotice(json),
    );
  }

  if (hasBalanceChange(plan)) {
    return callVault(
      directory,
      { kind: 'apply-plan', plan },
      signal,
      (notice, lifetime) => {
        if (!('approvalDigest' in notice) || !notice.financeReview) {
          throw new Error('plan_changed');
        }

        return reviewLinesInTerminal(
          changePlanSummary(plan),
          notice.approvalDigest,
          notice.financeReview,
          reviewTerminal(lifetime, output),
        );
      },
      reportCliBatchNotice(json),
    );
  }

  const digest = await reviewVaultPlan({ kind: 'changes', plan }, signal, output);

  if (!digest) {
    return { status: 'declined' };
  }

  return callVault(
    directory,
    { kind: 'apply-plan', plan },
    signal,
    async (notice) => approveReviewedPlan(notice, digest),
    reportCliBatchNotice(json),
  );
}

export function readFinancePlan(input: unknown) {
  const value = unwrapExportedPlan(input);

  return financeInput(financePlan, value);
}

export async function runFinanceCommand(
  args: string[],
  directory: string,
  signal: AbortSignal,
  finish?: (outcome: RuntimeOutcome) => void,
) {
  const json = args.includes('--json');

  try {
    const parsed = parseFinanceArgs(args);
    const result = await invokeFinanceCommand(parsed, directory, signal);

    process.stdout.write(`${formatFinanceResult(result, parsed.json)}\n`);

    finish?.(runtimeResultOutcome(result, signal));

    return 0;
  } catch (error) {
    const share = args[0] === 'tx' && args[1] === 'share';
    const result = share ? householdShareFailure(error) : financeFailure(error);

    finish?.(runtimeErrorOutcome(result.error, signal));

    if (error instanceof ReportedBatchNotice && !json) {
      return signal.aborted ? 130 : 1;
    }

    if (json) {
      process.stdout.write(`${JSON.stringify({ status: 'error', ...result })}\n`);
    } else {
      process.stderr.write(`${result.message}\n`);

      if (error instanceof InvalidFinanceInput && error.field === 'command') {
        process.stderr.write(`${financeUsage}\n`);
      }
    }

    return signal.aborted ? 130 : 1;
  }
}

async function invokeFinanceCommand(parsed: ParsedCommand, directory: string, signal: AbortSignal): Promise<Result> {
  if ('share' in parsed) {
    return runShareCommand(directory, parsed.share, parsed.json, signal);
  }

  if ('read' in parsed) {
    const result = await callVault(
      directory,
      { kind: 'finance-read', read: parsed.read },
      signal,
      undefined,
      reportCliBatchNotice(parsed.json),
    );

    if (parsed.planOut !== undefined && 'data' in result && 'plan' in result.data && result.data.plan) {
      const { plan } = result.data;

      return exportPlan(parsed.planOut, serializeChangePlan(plan), changePlanSummary(plan), signal);
    }

    return result;
  }

  if ('path' in parsed) {
    const file = await readPlanForApply(parsed.path);
    const plan = readFinancePlan(file.value);
    const result = await applyPlan(directory, plan, signal, parsed.json);

    await file.complete(result.status);

    return result;
  }

  if ('batchPath' in parsed) {
    if (parsed.planOut === undefined) {
      requireTerminal();
    }

    const value = await readPlan(parsed.batchPath);
    const input = financeInput(importBatchInput, value);
    const batch = parsed.paymentsInCurrentBalance ? { ...input, paymentsInCurrentBalance: true } : input;
    const prepared = await callVault(
      directory,
      { kind: 'prepare-import', batch },
      signal,
      undefined,
      reportCliBatchNotice(parsed.json),
    );

    if (prepared.status !== 'prepared' || !('plan' in prepared)) {
      return prepared;
    }

    if (parsed.planOut !== undefined) {
      return exportPlan(
        parsed.planOut,
        serializeRuntimeImportPlan(prepared.plan),
        importReview(prepared.plan).summary,
        signal,
      );
    }

    return applyPlan(directory, prepared.plan, signal, parsed.json);
  }

  return runFinanceWrite(directory, parsed.plan, parsed.planOut, parsed.json, signal);
}

async function exportPlan(path: string, contents: string, summary: string, signal: AbortSignal): Promise<Result> {
  await writeExportedPlan(path, contents, signal).catch(() => {
    signal.throwIfAborted();

    throw new Error('plan_export_failed');
  });

  return { status: 'exported', path, summary };
}

async function runFinanceWrite(
  directory: string,
  plan: ChangePlan,
  planOut: string | undefined,
  json: boolean,
  signal: AbortSignal,
): Promise<Result> {
  const [operation] = plan.operations;
  const prepareValuation = plan.operations.length === 1 && operation.kind === 'record_valuation';

  if (planOut !== undefined && !prepareValuation) {
    return exportPlan(planOut, serializeChangePlan(plan), changePlanSummary(plan), signal);
  }

  if (hasBalanceChange(plan)) {
    return applyPlan(directory, plan, signal, json);
  }

  if (plan.operations.length === 1) {
    const result = await callVault(
      directory,
      { kind: 'finance-write', requestId: plan.requestId, operation },
      signal,
      undefined,
      reportCliBatchNotice(json),
    );

    if (result.status !== 'approval_required') {
      return result;
    }

    if ('summary' in result && result.plan) {
      if (planOut !== undefined) {
        return exportPlan(planOut, serializeChangePlan(result.plan), result.summary, signal);
      }

      return applyPlan(directory, result.plan, signal, json);
    }
  }

  return applyPlan(directory, plan, signal, json);
}
