import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

import { reviewDetails, type ReviewPlan } from '@nive/finance';

import type { HouseholdReview } from './household-protocol';
import { importReviewCopy } from './import-review-copy';
import {
  importApprovalDigest,
  importReview,
  runtimeImportPlanDigest,
  selectImportDecisions,
  type ImportSelections,
  type RuntimeImportPlan,
} from './import-plan';

export function requireTerminal(stream: { isTTY?: boolean } = process.stdin) {
  if (!stream.isTTY) {
    throw new Error('terminal_required');
  }
}

export async function terminalQuestion(
  label: string,
  signal: AbortSignal,
  hidden = false,
  output: NodeJS.WriteStream = process.stdout,
): Promise<string> {
  requireTerminal();

  const muted = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const input = createInterface({
    input: process.stdin,
    output: hidden ? muted : output,
    terminal: true,
    historySize: 0,
  });
  const closed = new AbortController();
  const cancel = () => closed.abort();

  input.once('SIGINT', cancel);
  input.once('close', cancel);

  try {
    if (hidden) {
      output.write(label);
    }

    const answer = await input.question(hidden ? '' : label, { signal: AbortSignal.any([signal, closed.signal]) });

    return answer;
  } finally {
    input.off('close', cancel);
    input.close();

    if (hidden) {
      output.write('\n');
    }
  }
}

type OtherReview = Exclude<ReviewPlan, { kind: 'import' }>;
type ImportReview = { kind: 'import'; plan: RuntimeImportPlan; clippedInvoiceRows?: ReadonlySet<number> };
type ApprovedImport = { digest: string; draft: RuntimeImportPlan; selections: ImportSelections };

export function reviewInTerminal(review: OtherReview, terminal: ReviewTerminal): Promise<string | undefined>;
export function reviewInTerminal(review: ImportReview, terminal: ReviewTerminal): Promise<ApprovedImport | undefined>;

export async function reviewInTerminal(review: OtherReview | ImportReview, terminal: ReviewTerminal) {
  if (review.kind === 'import') {
    return reviewImportInTerminal(review, terminal);
  }

  const { digest, listing, summary } = await reviewDetails(review);

  return reviewLinesInTerminal(summary, digest, listing, terminal);
}

async function reviewImportInTerminal({ plan: draft, clippedInvoiceRows }: ImportReview, terminal: ReviewTerminal) {
  if (!terminal.isTTY) {
    throw new Error('terminal_required');
  }

  const { selections } = importReview(draft, clippedInvoiceRows);
  const draftDigest = await runtimeImportPlanDigest(draft);
  const content: ImportSelections = {};

  if (selections.length) {
    terminal.write(`Draft SHA-256 ${draftDigest}\nApproval covers this draft digest and your exact selections.\n`);
  }

  for (const {
    key,
    position: { group, row },
    label,
    choices,
  } of selections) {
    terminal.write(`${label}\n${choices.map((choice, index) => `  ${index + 1}. ${choice.label}`).join('\n')}\n`);

    while (!content[key]) {
      const response = await terminal.question(
        `Group ${group}, row ${row}. Select 1-${choices.length} or q to cancel. `,
      );
      const answer = response.trim();

      if (answer === 'q') {
        return undefined;
      }

      const choice = /^[1-9][0-9]*$/.test(answer) ? choices[Number(answer) - 1] : undefined;

      if (choice) {
        content[key] = choice.value;
      }
    }
  }

  const plan = selectImportDecisions(draft, content);
  const { summary, listing, compact, totals } = importReview(plan, clippedInvoiceRows);
  const copy = importReviewCopy();
  let details = listing;

  if (compact) {
    terminal.write(`${totals.join('\n')}\n`);

    const answer = await terminal.question(copy.seeDetails);

    if (answer.trim().toLowerCase() !== copy.yes) {
      details = [];
    }
  }

  const digest = await importApprovalDigest(draftDigest, content);
  const approved = await reviewLinesInTerminal(
    summary,
    digest,
    details,
    terminal,
    selections.length ? 'Draft and selections SHA-256' : 'SHA-256',
  );

  return approved ? { draft, selections: content, digest: approved } : undefined;
}

export function reviewTerminal(signal: AbortSignal, output: NodeJS.WriteStream): ReviewTerminal {
  return {
    isTTY: process.stdin.isTTY,
    rows: output.rows,
    write: (text) => {
      output.write(text);
    },
    question: (label) => terminalQuestion(label, signal, false, output),
  };
}

type ReviewTerminal = {
  isTTY?: boolean;
  rows?: number;
  write: (line: string) => void;
  question: (prompt: string) => Promise<string>;
};

export async function reviewHouseholdInTerminal(
  { scopeId, revision, personal, summaryLines, requireDetails, lines }: HouseholdReview,
  digest: string,
  terminal: ReviewTerminal,
) {
  const household = `Household ${scopeId} · Revision ${revision}`;
  const heading = personal ? `Personal ${personal.scopeId} · Revision ${personal.revision}\n${household}` : household;

  if (!summaryLines) {
    return reviewLinesInTerminal(heading, digest, lines, terminal);
  }

  requireTerminal(terminal);
  terminal.write(`${heading}\nSHA-256 ${digest}\n${summaryLines.join('\n')}\n`);

  if (!requireDetails && lines.length > reviewPageSize(terminal)) {
    const answer = await terminal.question(`See all ${lines.length} rows? [y/N] `);

    if (answer.trim().toLowerCase() !== 'y') {
      terminal.write(`${lines.length} rows were omitted from the display.\n`);

      return approveInTerminal(digest, terminal);
    }
  }

  return reviewPagesInTerminal(digest, lines, terminal);
}

export async function reviewLinesInTerminal(
  summary: string,
  digest: string,
  lines: string[],
  terminal: ReviewTerminal,
  digestLabel = 'SHA-256',
) {
  requireTerminal(terminal);
  terminal.write(`${summary}\n${digestLabel} ${digest}\n`);

  return reviewPagesInTerminal(digest, lines, terminal);
}

function reviewPageSize({ rows }: ReviewTerminal) {
  return Math.max(5, (rows ?? 24) - 4);
}

async function reviewPagesInTerminal(digest: string, lines: string[], terminal: ReviewTerminal) {
  const pageSize = reviewPageSize(terminal);

  for (let index = 0; index < lines.length; index += pageSize) {
    terminal.write(`${lines.slice(index, index + pageSize).join('\n')}\n`);

    if (index + pageSize >= lines.length) {
      break;
    }

    const answer = await terminal.question('Press Enter to continue or type q to cancel. ');

    if (answer !== '') {
      return undefined;
    }
  }

  return approveInTerminal(digest, terminal);
}

async function approveInTerminal(digest: string, terminal: ReviewTerminal) {
  const answer = await terminal.question('Apply this plan? [y/N] ');

  return answer === 'y' ? digest : undefined;
}
