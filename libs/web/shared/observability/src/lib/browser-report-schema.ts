import { z } from 'zod';

import {
  applications,
  type BrowserPerformanceMetric,
  browserPerformanceLimits,
  browserPerformanceMetrics,
  maximumBrowserLocationCoordinate,
  screens,
} from './contract';

const sourceCoordinate = z.int().min(1).max(maximumBrowserLocationCoordinate);

export const browserLocationSchema = z.strictObject({
  asset: z.string().regex(/^[a-f0-9]{64}$/),
  line: sourceCoordinate,
  column: sourceCoordinate,
});

export const browserPerformanceReportSchema = z
  .strictObject({
    application: z.enum(applications),
    screen: z.enum(screens),
    measurements: z
      .array(
        z.strictObject({
          name: z.enum(browserPerformanceMetrics),
          value: z.number().min(0).max(browserPerformanceLimits.durationMs),
        }),
      )
      .min(1)
      .max(browserPerformanceMetrics.length)
      .refine(
        (measurements) =>
          new Set(measurements.map(({ name }) => name)).size === measurements.length &&
          measurements.every(({ name, value }) => name !== 'cls' || value <= browserPerformanceLimits.cls),
      ),
  })
  .refine(
    ({ application, measurements }) =>
      application === 'web-app' || measurements.every(({ name }) => !name.startsWith('route_')),
  );

export function roundBrowserPerformanceValue(name: BrowserPerformanceMetric, value: number): number {
  return Number(value.toFixed(name === 'cls' ? 4 : 2));
}
