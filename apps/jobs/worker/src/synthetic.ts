import type { JobHandler } from '@nive/backend-assistant';

export const syntheticJob: JobHandler = async ({ nextStep, signal, recordStep }) => {
  for (let step = nextStep; step <= 3; step++) {
    signal.throwIfAborted();
    const saved = await recordStep(step);

    if (!saved) {
      return { state: 'permanent_failure' };
    }
  }

  return { state: 'ready' };
};
