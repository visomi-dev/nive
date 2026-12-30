import { leaseMs, type JobOutcome } from './policy';
import type { AssistantJobStore, Lease } from './store';

export type JobHandler = (job: {
  id: string;
  nextStep: number;
  signal: AbortSignal;
  recordStep: (number: number) => Promise<boolean>;
  reserveUsage: (modelCalls: number, costMicroUsd: number) => Promise<boolean>;
}) => Promise<JobOutcome>;

type RunnerStore = Pick<AssistantJobStore, 'claim' | 'finish' | 'recordStep' | 'renew' | 'reserveUsage'>;
type Interruption = 'time_limit' | 'lease_lost';

function resultOf(outcome: JobOutcome) {
  switch (outcome.state) {
    case 'ready':
    case 'waiting_app':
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

  async function bound(write: () => Promise<boolean>) {
    if (signal.aborted) {
      return false;
    }

    const accepted = await write();

    if (!accepted) {
      abort('lease_lost');
    }

    return accepted && !signal.aborted;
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
          id,
          nextStep: lease.nextStep,
          signal,
          recordStep: (number) => bound(() => store.recordStep(lease, number)),
          reserveUsage: (calls, cost) => bound(() => store.reserveUsage(lease, calls, cost)),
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
