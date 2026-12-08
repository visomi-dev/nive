import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

import { reviewDetails, type ReviewPlan } from '@nive/finance';

export function requireTerminal(input = process.stdin) {
  if (!input.isTTY) {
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

export async function reviewInTerminal(plan: ReviewPlan, terminal: ReviewTerminal) {
  const { digest, listing, summary } = await reviewDetails(plan);

  return reviewLinesInTerminal(summary, digest, listing, terminal);
}

type ReviewTerminal = {
  isTTY?: boolean;
  rows?: number;
  write: (line: string) => void;
  question: (prompt: string) => Promise<string>;
};

export async function reviewLinesInTerminal(
  summary: string,
  digest: string,
  lines: string[],
  terminal: ReviewTerminal,
) {
  if (!terminal.isTTY) {
    throw new Error('terminal_required');
  }

  const pageSize = Math.max(5, (terminal.rows ?? 24) - 4);

  terminal.write(`${summary}\nSHA-256 ${digest}\n`);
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

  const answer = await terminal.question('Apply this plan? [y/N] ');

  return answer === 'y' ? digest : undefined;
}
