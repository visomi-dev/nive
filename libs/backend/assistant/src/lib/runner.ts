import type { ModelCallMaximum, ModelUsage } from './balance/prices';
import { leaseMs, type JobOutcome } from './policy';
import type { AssistantJobStore, ChangeRound, Lease } from './store';

export type JobHandler = (job: {
  id: string;
  resultId: string;
  change?: ChangeRound;
  nextStep: number;
  signal: AbortSignal;
  recordStep: (number: number) => Promise<boolean>;
  authorizeModelCall: (
    callId: string,
    maximum: ModelCallMaximum,
  ) => Promise<'authorized' | 'already_authorized' | false>;
  settleModelCall: (callId: string, usage: ModelUsage) => Promise<boolean>;
}) => Promise<JobOutcome>;

type RunnerStore = Pick<
  AssistantJobStore,
  'claim' | 'finish' | 'recordStep' | 'renew' | 'authorizeModelCall' | 'settleModelCall'
>;
type Interruption = 'time_limit' | 'lease_lost';

function resultOf(outcome: JobOutcome) {
  switch (outcome.state) {
    case 'ready':
    case 'waiting_app':
    case 'change_off_topic':
      return outcome.state;
    case 'temporary_failure':
      return outcome.code === 'temporary_network' || outcome.code === 'temporary_provider'
        ? outcome.code
        : 'handler_failed';
    default:
      return 'handler_failed';
  }
}

export async function runAssistantJob(store: RunnerStore, handler: JobHandler, id: string) {
  const lease = await store.claim(id);

  if (!lease) {
    return 'ignored';
  }

  const controller = new AbortController();
  const { signal } = controller;
  let interrupt: (reason: Interruption) => void;
  const interruption = new Promise<Interruption>((resolve) => {
    interrupt = resolve;
  });

  function abort(reason: Interruption) {
    interrupt(reason);
    controller.abort();
  }

  const timeLimit = setTimeout(abort, lease.remainingMs, 'time_limit');
  let leaseLimit = setTimeout(abort, leaseMs, 'lease_lost');
  let heartbeat: ReturnType<typeof setTimeout>;

  async function bound<T>(write: () => Promise<T | false>): Promise<T | false> {
    if (signal.aborted) {
      return false;
    }

    const accepted = await write();

    if (accepted === false) {
      abort('lease_lost');
    }

    return signal.aborted ? false : accepted;
  }

  async function renew(heldLease: Lease) {
    const started = performance.now();

    const renewed = await bound(() => store.renew(heldLease)).catch(() => false);

    if (renewed && !signal.aborted) {
      clearTimeout(leaseLimit);
      leaseLimit = setTimeout(abort, Math.max(0, leaseMs - (performance.now() - started)), 'lease_lost');
      heartbeat = setTimeout(() => void renew(heldLease), leaseMs / 3);
    } else {
      abort('lease_lost');
    }
  }

  heartbeat = setTimeout(() => void renew(lease), leaseMs / 3);

  try {
    const work = Promise.resolve()
      .then(() =>
        handler({
          id: lease.id,
          resultId: lease.token,
          change: lease.change,
          nextStep: lease.nextStep,
          signal,
          recordStep: (number) => bound(() => store.recordStep(lease, number)),
          authorizeModelCall: (callId, maximum) => bound(() => store.authorizeModelCall(lease, callId, maximum)),
          settleModelCall: (callId, usage) => bound(() => store.settleModelCall(lease, callId, usage)),
        }),
      )
      .then(resultOf)
      .catch(() => 'handler_failed' as const);
    const result = await Promise.race([work, interruption]);

    if (result === 'lease_lost') {
      return 'interrupted';
    }

    const state = await store.finish(lease, result);

    return state === false ? 'interrupted' : state;
  } finally {
    clearTimeout(timeLimit);
    clearTimeout(leaseLimit);
    clearTimeout(heartbeat);
    controller.abort();
  }
}
