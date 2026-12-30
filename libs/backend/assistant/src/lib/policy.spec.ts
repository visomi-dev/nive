import { describe, expect, it } from 'vitest';

import { finishedPartStates, personTransitionSources, retryDelay, terminalStates } from './policy';

describe('assistant job policy', () => {
  it('allows the app to resume waiting jobs and review ready jobs', () => {
    expect(personTransitionSources).toEqual({
      queued: ['waiting_app', 'changes_requested'],
      confirmed: ['ready'],
      discarded: ['ready'],
      changes_requested: ['ready'],
    });

    for (const sources of Object.values(personTransitionSources)) {
      expect(sources.some((state) => terminalStates.includes(state))).toBe(false);
    }

    expect(finishedPartStates).toEqual(['ready', 'confirmed', 'discarded', 'expired', 'failed']);
  });

  it('backs off exponentially with jitter and caps retries at three', () => {
    expect([1, 2, 3, 4].map((attempt) => retryDelay(attempt, 0))).toEqual([10_000, 40_000, 160_000, undefined]);
    expect([1, 2, 3, 4].map((attempt) => retryDelay(attempt, 0.5))).toEqual([12_500, 50_000, 200_000, undefined]);
  });
});
