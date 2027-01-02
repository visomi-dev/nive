import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { invoiceBatchCopy } from './invoice-batch-review-copy';
import {
  invoiceBatchFailure,
  invoiceReviewFields,
  invoiceReviewLines,
  selectInvoiceLinks,
} from './invoice-batch-review';
import { reviewInvoiceBatch, saveInvoiceBatch } from './invoice-batch-save';
import { requireTerminal, reviewTerminal } from './terminal';
import { reportCliBatchNotice } from './vault-cli';
import type { CallPersonalVault } from './vault-socket';

export const invoiceBatchUsage = 'nive sat import <folder-or-zip> [--json]';

function invoicePath(args: string[]) {
  try {
    const [action, ...rest] = args;
    const { positionals, values } = parseArgs({
      args: rest,
      options: { json: { type: 'boolean' } },
      allowPositionals: true,
    });

    if (action === 'import' && positionals.length === 1 && positionals[0]) {
      return { path: resolve(positionals[0]), json: values.json === true };
    }
  } catch {
    throw new Error('sat_usage');
  }

  throw new Error('sat_usage');
}

type Output = { stdout: (text: string) => void; stderr: (text: string) => void };
type Result = Awaited<ReturnType<typeof saveInvoiceBatch>>;

const processOutput: Output = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

export async function runInvoiceBatchCommand(
  args: string[],
  directory: string,
  signal: AbortSignal,
  io?: Output & { terminal: ReturnType<typeof reviewTerminal>; invoke?: CallPersonalVault },
): Promise<number> {
  const output = io ?? processOutput;
  let json = args.includes('--json');

  try {
    const parsed = invoicePath(args);

    json = parsed.json;

    const terminal = io?.terminal ?? reviewTerminal(signal, json ? process.stderr : process.stdout);

    requireTerminal(terminal);

    const prepared = await reviewInvoiceBatch(parsed.path, { directory, signal, invoke: io?.invoke });
    const links = await reviewBatchInTerminal(prepared.review, terminal);

    signal.throwIfAborted();

    if (!links) {
      output.stdout(statusLine('decline', json));

      return 0;
    }

    const result = await saveInvoiceBatch(prepared, links, undefined, reportCliBatchNotice(json));

    printInvoiceResult(result, output, json);

    if (signal.aborted) {
      return 130;
    }

    return result.status === 'applied' ? 0 : 1;
  } catch (error) {
    return printInvoiceFailure(error, output, json, signal);
  }
}

function statusLine(status: 'decline' | 'cancelled', json: boolean) {
  return `${json ? JSON.stringify({ status }) : invoiceBatchCopy().declined}\n`;
}

function printInvoiceResult(result: Result, output: Output, json: boolean) {
  if (json) {
    output.stdout(`${JSON.stringify(result)}\n`);

    return;
  }

  output.stdout(`${invoiceBatchCopy().links(result.linksSaved)}\n`);

  if (result.originalsMessage) {
    output.stdout(`${result.originalsMessage}\n`);
  }

  if ('message' in result) {
    output.stderr(`${result.message}\n`);
  }
}

function printInvoiceFailure(error: unknown, output: Output, json: boolean, signal: AbortSignal) {
  if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
    output.stdout(statusLine('cancelled', json));

    return 130;
  }

  const copy = invoiceBatchCopy();
  const failure =
    error instanceof Error && error.message === 'terminal_required'
      ? { error: 'terminal_required', message: copy.terminalRequired }
      : invoiceBatchFailure(error);

  if (failure.error === 'sat_owner_rfc_required') {
    failure.message = copy.terminalOwnerRfcRequired;
  }

  if (json) {
    output.stdout(`${JSON.stringify({ status: 'error', ...failure })}\n`);
  } else {
    output.stderr(`${failure.message}\n`);
  }

  return 1;
}

async function reviewBatchInTerminal(
  review: Awaited<ReturnType<typeof reviewInvoiceBatch>>['review'],
  terminal: ReturnType<typeof reviewTerminal>,
) {
  const copy = invoiceBatchCopy();
  const fields = invoiceReviewFields(review.proposals);
  const content: Record<string, string> = {};
  const selected: string[] = [];

  if (fields.length) {
    terminal.write(`${copy.notice}\n`);
  }

  for (const { key, label, choices } of fields) {
    terminal.write(`${label}\n${choices.map((choice, index) => `  ${index + 1}. ${choice.label}`).join('\n')}\n`);

    while (!content[key]) {
      const response = await terminal.question(copy.choose(choices.length));
      const answer = response.trim().toLowerCase();

      if (answer === 'q') {
        return;
      }

      const choice = /^[1-9]\d*$/.test(answer) ? choices[Number(answer) - 1] : undefined;

      if (choice) {
        content[key] = choice.value;
        selected.push(`${label} → ${choice.label}`);
      }
    }
  }

  const links = selectInvoiceLinks(review.proposals, content);

  terminal.write(`${[...invoiceReviewLines(review), ...selected].join('\n')}\n`);

  const answer = await terminal.question(copy.confirm);

  return answer.trim().toLowerCase() === copy.yes ? links : undefined;
}
