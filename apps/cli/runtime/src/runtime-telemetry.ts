import { incompleteInvitation } from './household-invite-protocol';
import { spawnRuntime } from './runtime-process';
import { doNotTrack, runtimeTelemetryEnabled } from './telemetry-consent';
import { sendRuntimeActivity } from './telemetry-transport';

import {
  maximumRuntimeDurationMs,
  runtimeCommands,
  runtimeTools,
  type RuntimeActivity,
  type RuntimeOutcome,
} from '@visomi-stack/web-shared-observability';

const commands = new Set<string>(runtimeCommands);
const tools = new Set<string>(runtimeTools);
const financeGroups = new Set(['accounts', 'debt', 'goals', 'tx', 'budget', 'shopping', 'reminders', 'changes']);
const householdGroups = new Set(['expense', 'contribution', 'recurring']);

export function runtimeCommandName([group, action, subcommand]: readonly string[]): string | undefined {
  if (group === 'household' && action === 'changes') {
    return runtimeCommandName([action, subcommand]);
  }

  if (group === 'household') {
    const nested = householdGroups.has(action) || (action === 'invite' && subcommand === 'cancel');
    const name = nested ? `household ${action} ${subcommand}` : `household ${action}`;

    return commands.has(name) ? name : undefined;
  }

  const choice = action && !action.startsWith('-') ? action : 'list';
  const name = financeGroups.has(group) ? `${group} ${choice}` : group;

  return commands.has(name) ? name : undefined;
}

type RuntimeSender = (directory: string, activity: RuntimeActivity) => void | Promise<void>;

function runtimeActivityTimer(directory: string, name: RuntimeActivity['name'], send: RuntimeSender) {
  const started = performance.now();
  const enabledAtStart = runtimeTelemetryEnabled(directory);
  let finished = false;

  return (outcome: RuntimeOutcome): void => {
    if (finished) {
      return;
    }

    finished = true;
    const durationMs = Math.min(maximumRuntimeDurationMs, Math.round(performance.now() - started));

    void enabledAtStart
      .then(async (enabled) => {
        if (!enabled || doNotTrack()) {
          return;
        }

        const stillEnabled = await runtimeTelemetryEnabled(directory);

        if (stillEnabled) {
          await send(directory, { name, outcome, durationMs });
        }
      })
      .catch(() => undefined);
  };
}

function sendDetached(directory: string, activity: RuntimeActivity): void {
  spawnRuntime('telemetry-sender.mjs', [JSON.stringify(activity)], {
    NIVE_RUNTIME_DIR: directory,
    NIVE_WEB_ORIGIN: process.env['NIVE_WEB_ORIGIN'],
    DO_NOT_TRACK: process.env['DO_NOT_TRACK'],
    SystemRoot: process.env['SystemRoot'],
    LOCALAPPDATA: process.env['LOCALAPPDATA'],
  });
}

export function commandActivity(directory: string, args: string[]) {
  const name = runtimeCommandName(args);

  if (name && !doNotTrack()) {
    return runtimeActivityTimer(directory, name as RuntimeActivity['name'], sendDetached);
  }

  return undefined;
}

export function toolActivity(directory: string, name: string) {
  if (tools.has(name) && !doNotTrack()) {
    return runtimeActivityTimer(directory, name as RuntimeActivity['name'], sendRuntimeActivity);
  }

  return undefined;
}

const rejectedStatuses = new Set(['decline', 'declined', 'denied', 'rejected', 'approval_required']);
const cancelledStatuses = new Set(['cancel', 'cancelled']);
const rejectedErrors = new Set([
  'approval_required',
  'invalid',
  'invalid_input',
  'invalid_plan',
  'locked',
  'login_required',
  'not_enrolled',
  'usage',
]);

export function runtimeResultOutcome(result: object, signal: AbortSignal): RuntimeOutcome {
  if (signal.aborted) {
    return 'cancelled';
  }

  if ('error' in result) {
    return runtimeErrorOutcome(result.error, signal);
  }

  if ('status' in result && typeof result.status === 'string') {
    if (incompleteInvitation(result.status)) {
      return 'error';
    }

    if (rejectedStatuses.has(result.status)) {
      return 'rejected';
    }

    if (cancelledStatuses.has(result.status)) {
      return 'cancelled';
    }
  }

  return 'success';
}

export function runtimeErrorOutcome(error: unknown, signal: AbortSignal): RuntimeOutcome {
  const code = error instanceof Error ? error.message : error;

  if (signal.aborted || code === 'cancelled') {
    return 'cancelled';
  }

  return typeof code === 'string' && rejectedErrors.has(code) ? 'rejected' : 'error';
}
