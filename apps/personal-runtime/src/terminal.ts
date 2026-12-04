import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

import { bootstrapDigest, bootstrapListing, bootstrapSummary, type BootstrapPlan } from '@nive/finance';

const stdout = (value: string) => process.stdout.write(value);

export function requireTerminal(input = process.stdin) {
  if (!input.isTTY) {
    throw new Error('terminal_required');
  }
}

export async function terminalQuestion(label: string, signal: AbortSignal, hidden = false): Promise<string> {
  requireTerminal();

  const muted = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const input = createInterface({
    input: process.stdin,
    output: hidden ? muted : process.stdout,
    terminal: true,
    historySize: 0,
  });
  const closed = new AbortController();
  const cancel = () => closed.abort();

  input.once('SIGINT', cancel);
  input.once('close', cancel);

  try {
    if (hidden) {
      stdout(label);
    }

    const answer = await input.question(hidden ? '' : label, { signal: AbortSignal.any([signal, closed.signal]) });

    return answer;
  } finally {
    input.off('close', cancel);
    input.close();

    if (hidden) {
      stdout('\n');
    }
  }
}

export async function reviewInTerminal(
  plan: BootstrapPlan,
  terminal: {
    isTTY?: boolean;
    rows?: number;
    write: (line: string) => void;
    question: (prompt: string) => Promise<string>;
  },
) {
  if (!terminal.isTTY) {
    throw new Error('terminal_required');
  }

  const digest = await bootstrapDigest(plan);
  const lines = bootstrapListing(plan);
  const pageSize = Math.max(5, (terminal.rows ?? 24) - 4);

  terminal.write(`${bootstrapSummary(plan)}\nSHA-256 ${digest}\n`);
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
