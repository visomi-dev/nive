import { parseArgs } from 'node:util';

import { ownerRfc, type ChangePlan } from '@nive/finance';

import { readOwnerRfc } from './file-import';
import { InvalidFinanceInput } from './finance-errors';
import { runImportTerminalCommand, type ImportTerminalIO } from './import-terminal-command';
import { requireTerminal, reviewInTerminal } from './terminal';
import { approveReviewedPlan } from './vault-socket';

export const ownerRfcUsage = 'nive sat rfc [<RFC> | --clear] [--json]';

function rfcInput(args: string[]) {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { clear: { type: 'boolean' }, json: { type: 'boolean' } },
    });

    if (positionals.length <= 1 && !(values.clear && positionals.length)) {
      return values.clear ? null : positionals[0];
    }
  } catch {
    throw new InvalidFinanceInput('arguments');
  }

  throw new InvalidFinanceInput('rfc');
}

export function runOwnerRfcCommand(args: string[], directory: string, signal: AbortSignal, io?: ImportTerminalIO) {
  return runImportTerminalCommand(
    args.includes('--json'),
    directory,
    signal,
    async ({ terminal, invoke }) => {
      const input = rfcInput(args);

      if (input === undefined) {
        const saved = await readOwnerRfc(directory, signal, invoke);

        return {
          result: { status: 'import_profile', ownerRfc: saved },
          text: saved === null ? 'No RFC saved. Use nive sat rfc <RFC> to save it.' : `Saved RFC ${saved}`,
        };
      }

      const parsed = ownerRfc.nullable().safeParse(input);

      if (!parsed.success) {
        throw new InvalidFinanceInput('rfc');
      }

      const rfc = parsed.data;
      const plan: ChangePlan = { requestId: crypto.randomUUID(), operations: [{ kind: 'set_owner_rfc', rfc }] };

      requireTerminal(terminal);
      const digest = await reviewInTerminal({ kind: 'changes', plan }, terminal);

      signal.throwIfAborted();

      if (!digest) {
        return { result: { status: 'declined' }, text: 'Plan declined.' };
      }

      const result = await invoke(directory, { kind: 'apply-plan', plan }, signal, async (notice) =>
        approveReviewedPlan(notice, digest),
      );

      if (result.status !== 'applied' && result.status !== 'already_applied') {
        throw new Error('unavailable');
      }

      return { result, text: rfc === null ? 'RFC cleared.' : 'RFC saved.' };
    },
    io,
  );
}
