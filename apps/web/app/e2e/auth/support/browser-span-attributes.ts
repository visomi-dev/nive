import { z } from 'zod';

import {
  applications,
  browserErrorCodes,
  browserErrorKinds,
  type BrowserPerformanceMetric,
  browserPerformanceMetrics,
  screens,
} from '@visomi-stack/web-shared-observability';
import {
  browserLocationSchema,
  browserPerformanceReportSchema,
  roundBrowserPerformanceValue,
} from '@visomi-stack/web-shared-observability/browser-report-schema';

const browserAttributes = {
  'frontend.application': z.enum(applications),
  'frontend.screen': z.enum(screens),
};
const { asset, line, column } = browserLocationSchema.shape;

export const frontendErrorAttributes = z
  .strictObject({
    ...browserAttributes,
    operation: z.literal('frontend.error'),
    outcome: z.literal('client_error'),
    'frontend.error.code': z.enum(browserErrorCodes),
    'frontend.error.kind': z.enum(browserErrorKinds),
    'frontend.release': z.union([z.literal('unknown'), z.string().regex(/^[a-f0-9]{64}$/)]),
    'code.asset': asset.optional(),
    'code.line': line.optional(),
    'code.column': column.optional(),
  })
  .refine(({ 'code.asset': assetId, 'code.line': row, 'code.column': col, 'frontend.release': release }) =>
    release === 'unknown'
      ? assetId === undefined && row === undefined && col === undefined
      : assetId !== undefined && row !== undefined && col !== undefined,
  );

const measurementAttributes: Partial<
  Record<`frontend.performance.${BrowserPerformanceMetric}`, z.ZodOptional<z.ZodNumber>>
> = Object.fromEntries(
  browserPerformanceMetrics.map((name) => [`frontend.performance.${name}`, z.number().optional()]),
);

export const frontendPerformanceAttributes = z
  .strictObject({
    ...browserAttributes,
    operation: z.literal('frontend.performance'),
    outcome: z.literal('success'),
    ...measurementAttributes,
  })
  .refine((attributes) => {
    const measurements = browserPerformanceMetrics.flatMap((name) => {
      const value = attributes[`frontend.performance.${name}`];

      return value === undefined ? [] : [{ name, value }];
    });
    const report = browserPerformanceReportSchema.safeParse({
      application: attributes['frontend.application'],
      screen: attributes['frontend.screen'],
      measurements,
    });

    // The intake rounds before exporting; extra precision in a captured span is a regression.
    return (
      report.success &&
      report.data.measurements.every(({ name, value }) => value === roundBrowserPerformanceValue(name, value))
    );
  }, 'Invalid frontend performance measurements');
