import { describe, expect, it } from 'vitest';

import { finishedPartStates, retryDelay } from './policy';

describe('assistant job policy', () => {
  it('treats ready and terminal jobs as finished batch parts', () => {
    expect(finishedPartStates).toEqual(['ready', 'confirmed', 'discarded', 'expired', 'failed']);
  });

  it('backs off exponentially with jitter and caps retries at three', () => {
    expect([1, 2, 3, 4].map((attempt) => retryDelay(attempt, 0))).toEqual([10_000, 40_000, 160_000, undefined]);
    expect([1, 2, 3, 4].map((attempt) => retryDelay(attempt, 0.5))).toEqual([12_500, 50_000, 200_000, undefined]);
  });
});
