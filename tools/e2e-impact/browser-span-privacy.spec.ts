import { expect, test } from 'vitest';

import {
  frontendErrorAttributes,
  frontendPerformanceAttributes,
} from '../../apps/web/app-e2e/auth/support/browser-span-attributes';

const performanceSpan = {
  operation: 'frontend.performance',
  outcome: 'success',
  'frontend.application': 'web-site',
  'frontend.screen': 'home',
};

test('requires a measurement and restricts route timing to the app', () => {
  const routeTiming = { ...performanceSpan, 'frontend.performance.route_completed': 7.43 };

  expect(frontendPerformanceAttributes.safeParse(performanceSpan).success).toBe(false);
  expect(frontendPerformanceAttributes.safeParse(routeTiming).success).toBe(false);
  expect(frontendPerformanceAttributes.safeParse({ ...routeTiming, 'frontend.application': 'web-app' }).success).toBe(
    true,
  );
});

test.each([
  ['load', 7.43, 7.43291],
  ['cls', 0.4329, 0.43291],
] as const)('only accepts exported %s values at the intake precision', (metric, rounded, unrounded) => {
  const key = `frontend.performance.${metric}`;

  expect(frontendPerformanceAttributes.safeParse({ ...performanceSpan, [key]: rounded }).success).toBe(true);
  expect(frontendPerformanceAttributes.safeParse({ ...performanceSpan, [key]: unrounded }).success).toBe(false);
});

test('requires the asset, line and column together for a frontend error', () => {
  const errorSpan = {
    operation: 'frontend.error',
    outcome: 'client_error',
    'frontend.application': 'web-app',
    'frontend.screen': 'dashboard',
    'frontend.error.code': 'unhandled_exception',
    'frontend.error.kind': 'Error',
    'frontend.release': 'unknown',
  };
  const withLocation = {
    ...errorSpan,
    'frontend.release': 'a'.repeat(64),
    'code.asset': 'b'.repeat(64),
    'code.line': 10,
    'code.column': 5,
  };

  expect(frontendErrorAttributes.safeParse(errorSpan).success).toBe(true);
  expect(frontendErrorAttributes.safeParse(withLocation).success).toBe(true);
  expect(frontendErrorAttributes.safeParse({ ...errorSpan, 'code.line': 10 }).success).toBe(false);
  expect(frontendErrorAttributes.safeParse({ ...withLocation, 'code.column': undefined }).success).toBe(false);
});
