import type { TestInfo } from '@playwright/test';

type Sleep = { started: number; databaseMs: number; cooldownMs: number; ended?: number };
type Wait = { requests: number; started: number; ended?: number; sleeps: Sleep[] };

const waitsByTest = new WeakMap<TestInfo, Wait[]>();

export function recordRequestWindowWaits(info: TestInfo): readonly Wait[] {
  const waits: Wait[] = [];

  waitsByTest.set(info, waits);

  return waits;
}

export function startRequestWindowWait(info: TestInfo, requests: number) {
  const waits = waitsByTest.get(info);

  if (!waits) {
    return;
  }

  const wait: Wait = { requests, started: performance.now(), sleeps: [] };

  waits.push(wait);

  return {
    startSleep(databaseMs: number, cooldownMs: number) {
      const sleep: Sleep = { started: performance.now(), databaseMs, cooldownMs };

      wait.sleeps.push(sleep);

      return () => {
        sleep.ended = performance.now();
      };
    },
    finish() {
      wait.ended = performance.now();
    },
  };
}
