import { DestroyRef, inject } from '@angular/core';

import { BrowserTelemetry } from '../../observability/browser-telemetry';

import type { WelcomeCheckpoint } from './welcome-checkpoint';

import type { BrowserOutcome } from '@visomi-stack/web-shared-observability';

type Step = WelcomeCheckpoint['step'];

export function welcomeActivity() {
  const telemetry = inject(BrowserTelemetry, { optional: true });
  let observed: Step | undefined;
  let timing: ReturnType<BrowserTelemetry['productPhase']> | undefined;

  inject(DestroyRef).onDestroy(() => timing?.('cancelled'));

  return {
    observe(step: Step | undefined): void {
      if (!step || step === observed) {
        return;
      }

      if (observed) {
        timing?.('cancelled');
      } else {
        telemetry?.featureOpened('onboarding');
      }

      observed = step;
      timing = telemetry?.productPhase('onboarding', step);
    },
    finish(step: Step, outcome: BrowserOutcome, finished = false): void {
      if (observed === step) {
        timing?.(outcome, finished);
      }
    },
    retry(outcome: BrowserOutcome): void {
      if (!observed) {
        return;
      }

      timing?.(outcome);
      timing = telemetry?.productPhase('onboarding', observed);
    },
  };
}
