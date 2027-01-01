import { safeTerminalText } from '@nive/finance';

import { financeFailure } from './finance-errors';
import { reviewTerminal } from './terminal';
import { reportCliBatchNotice } from './vault-cli';
import { callVault, ReportedBatchNotice, type CallPersonalVault } from './vault-socket';

type Terminal = ReturnType<typeof reviewTerminal>;
export type ImportTerminalIO = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  terminal: Terminal;
  invoke?: CallPersonalVault;
};

export type ImportTerminalContext = {
  directory: string;
  signal: AbortSignal;
  terminal: Terminal;
  invoke: CallPersonalVault;
};

type Response = { result: object; text: string; code?: number };

export function importTerminalFailure(error: unknown, signal: AbortSignal) {
  return signal.aborted || (error instanceof Error && error.name === 'AbortError')
    ? { status: 'cancelled' as const }
    : { status: 'error' as const, ...financeFailure(error) };
}

export async function runImportTerminalCommand(
  json: boolean,
  directory: string,
  signal: AbortSignal,
  run: (context: ImportTerminalContext) => Promise<Response>,
  io?: ImportTerminalIO,
) {
  const {
    stdout,
    stderr,
    terminal,
    invoke: apply = callVault,
  }: ImportTerminalIO = io ?? {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    terminal: reviewTerminal(signal, json ? process.stderr : process.stdout),
  };
  const invoke: CallPersonalVault = (path, command, lifetime, approve) =>
    apply(path, command, lifetime, approve, reportCliBatchNotice(json));
  const response = await run({ directory, signal, terminal, invoke }).catch((error: unknown): Response => {
    const result = importTerminalFailure(error, signal);

    if (result.status === 'cancelled') {
      return { result, text: 'Review cancelled.', code: 130 };
    }

    return { result, text: error instanceof ReportedBatchNotice ? '' : result.message, code: 1 };
  });

  const { result, text, code = 0 } = response;

  if (json) {
    stdout(`${safeTerminalText(JSON.stringify(result))}\n`);
  } else if (text) {
    (code === 1 ? stderr : stdout)(`${text}\n`);
  }

  return code;
}
