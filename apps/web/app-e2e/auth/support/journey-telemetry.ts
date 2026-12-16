import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { formatMoney } from '@nive/finance';
import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import { expect, type Page, type Response } from '@playwright/test';
import { z } from 'zod';

import { gatewayCaptureFiles, gatewayLifecycleEvents } from './auth-fixture-config';
import { frontendErrorAttributes, frontendPerformanceAttributes } from './browser-span-attributes';
import { decodeTraceExport } from './otlp';

import { featureForOperation, isHttpOperation } from '@visomi-stack/web-backend-shared';
import {
  browserFlowFeature,
  browserUsageFeature,
  isBrowserActivity,
  productFlowFeature,
  runtimeActivityFeature,
  runtimeActivitySchema,
  telemetryFeatures,
} from '@visomi-stack/web-shared-observability';

const requestIdSchema = z.uuidv4();
const traceId = z.string().regex(/^(?!0{32}$)[a-f\d]{32}$/);
const spanId = z.string().regex(/^(?!0{16}$)[a-f\d]{16}$/);
const version = z.string().regex(/^(?:\d{1,5}\.\d{1,5}\.\d{1,5}|unknown)$/);
const statusSchema = z.int().min(100).max(599);
const outcomeSchema = z.enum([
  'success',
  'client_error',
  'server_error',
  'aborted',
  'job_failed',
  'rejected',
  'error',
  'cancelled',
]);
const vaultOperation = z.enum(['vault.sync.push', 'vault.sync.pull', 'vault.devices.revoke']);
const vaultResponse = z.strictObject({ requestId: requestIdSchema, operation: vaultOperation, status: statusSchema });

type VaultResponse = z.infer<typeof vaultResponse>;

const logMetadata = {
  level: z.literal(30),
  service: z.literal('web-gateway'),
  version,
  environment: z.literal('test'),
};
const completion = z.strictObject({
  ...logMetadata,
  event: z.enum(['http.request', 'job.execute', 'realtime.operation', 'frontend.error', 'frontend.performance']),
  msg: z.string(),
  outcome: outcomeSchema,
  duration: z.number().nonnegative(),
  status: statusSchema.optional(),
  requestId: requestIdSchema,
  traceId,
  spanId,
});
const lifecycle = z.strictObject({
  ...logMetadata,
  event: z.enum(gatewayLifecycleEvents),
  msg: z.string(),
  code: z.enum(['none', 'startup_failed', 'shutdown_failed', 'shutdown_timeout']),
});

const gatewayLog = z.union([completion, lifecycle]).refine((record) => record.msg === record.event);

const featureSchema = z.enum(telemetryFeatures);
const errorCategorySchema = z.enum([
  'none',
  'cancelled',
  'unavailable',
  'internal',
  'invalid_request',
  'unauthenticated',
  'forbidden',
  'not_found',
  'conflict',
  'rate_limited',
  'rejected',
]);
const spanAttributes = {
  'http.request': z
    .strictObject({
      operation: z.union([z.literal('http.request'), z.custom(isHttpOperation)]),
      outcome: outcomeSchema,
      feature: featureSchema.optional(),
      'error.category': errorCategorySchema.optional(),
      'http.response.status_code': statusSchema.optional(),
    })
    .refine(
      (row) =>
        row.feature === featureForOperation(row.operation) &&
        (row.feature === undefined) === (row['error.category'] === undefined),
    ),
  'realtime.operation': z.strictObject({
    operation: z.custom(isHttpOperation).refine((operation) => featureForOperation(operation) === 'realtime'),
    outcome: outcomeSchema,
    feature: z.literal('realtime'),
    'error.category': errorCategorySchema,
  }),
  'job.execute': z.strictObject({ operation: z.literal('job.execute'), outcome: outcomeSchema }),
  'frontend.error': frontendErrorAttributes,
  'frontend.performance': frontendPerformanceAttributes,
  'frontend.flow': z
    .strictObject({
      feature: featureSchema,
      flow: z.string(),
      outcome: z.string(),
      duration_ms: z.number(),
    })
    .refine(({ feature, flow, outcome, duration_ms }) => {
      const activity = { kind: 'flow', flow, outcome, durationMs: duration_ms };

      return isBrowserActivity(activity) && activity.kind === 'flow' && browserFlowFeature(activity.flow) === feature;
    }),
  'frontend.vault.phase': z
    .strictObject({
      feature: z.literal('vault'),
      phase: z.string(),
      outcome: z.string(),
      duration_ms: z.number(),
      temperature: z.string().optional(),
      prf_outputs: z.string().optional(),
    })
    .refine(({ phase, outcome, duration_ms, temperature, prf_outputs }) =>
      isBrowserActivity({
        kind: 'vault_phase',
        phase,
        outcome,
        durationMs: duration_ms,
        ...(temperature === undefined ? {} : { temperature }),
        ...(prf_outputs === undefined ? {} : { prfOutputs: prf_outputs }),
      }),
    ),
  'frontend.product.flow': z
    .strictObject({
      feature: featureSchema,
      flow: z.string(),
      phase: z.string(),
      outcome: z.string(),
      duration_ms: z.number(),
    })
    .refine(({ feature, flow, phase, outcome, duration_ms }) => {
      const activity = { kind: 'product_flow', flow, phase, outcome, durationMs: duration_ms };

      return (
        isBrowserActivity(activity) && activity.kind === 'product_flow' && productFlowFeature(activity.flow) === feature
      );
    }),
  'frontend.product.usage': z
    .strictObject({ feature: featureSchema, flow: z.string(), event: z.string() })
    .refine(({ feature, flow, event }) => {
      const activity = { kind: 'product_usage', feature: flow, event };

      return (
        isBrowserActivity(activity) &&
        activity.kind === 'product_usage' &&
        productFlowFeature(activity.feature) === feature
      );
    }),
  'frontend.usage': z.strictObject({ feature: featureSchema, event: z.string() }).refine(({ feature, event }) => {
    const activity = { kind: 'usage', event };

    return isBrowserActivity(activity) && activity.kind === 'usage' && browserUsageFeature(activity.event) === feature;
  }),
  'agent.runtime': z
    .strictObject({
      feature: z.enum(['runtime', 'mcp']),
      name: z.string(),
      outcome: z.string(),
      duration_ms: z.number(),
    })
    .refine(({ feature, name, outcome, duration_ms }) => {
      const activity = runtimeActivitySchema.safeParse({ name, outcome, durationMs: duration_ms });

      return activity.success && runtimeActivityFeature(activity.data.name) === feature;
    }),
  'auth.session.lost': z.strictObject({ feature: z.literal('auth') }),
};
const spanIdentity = z.strictObject({
  name: z.enum(Object.keys(spanAttributes) as (keyof typeof spanAttributes)[]),
  traceId,
  spanId,
});
const resourceMetadata = z.strictObject({
  'service.name': z.literal('web-gateway'),
  'service.version': version,
  'deployment.environment.name': z.literal('test'),
});
const scopeMetadata = z.strictObject({ name: z.literal('visomi-stack.operational'), version });

type TraceExport = ReturnType<typeof decodeTraceExport>;

function approvedSpans(groups: TraceExport) {
  return groups.flatMap((group) => {
    resourceMetadata.parse(group.resource);

    return group.scopes.flatMap(({ spans, ...metadata }) => {
      scopeMetadata.parse(metadata);

      return spans.map(({ attributes, ...identity }) => {
        const span = spanIdentity.parse(identity);

        spanAttributes[span.name].parse(attributes);

        return { ...span, attributes };
      });
    });
  });
}

export function expectPrivateIdentifiers(name: string, captured: Buffer | string, identifiers: string[]) {
  expect(
    identifiers.some((value) => captured.includes(value)),
    `${name} contains a private identifier`,
  ).toBe(false);
}

function expectPrivateAmounts(name: string, captured: string, amounts: string[]) {
  // Normalize grouped numbers before matching whole tokens.
  const contents = captured.replaceAll(/(?<!\d)\d{1,3}(?:,\d{3})+(?!\d)/g, (grouped) => grouped.replaceAll(',', ''));
  const tokens = new Set(contents.match(/(?<![\da-f.])\d+(?:\.\d+)?(?![\da-f]|\.\d)/gi));

  expect(
    amounts.some((amount) => {
      const magnitude = amount.replace(/^-/, '');

      return tokens.has(magnitude) || tokens.has(formatMoney(magnitude, 'MXN'));
    }),
    `${name} contains a private amount`,
  ).toBe(false);
}

export function expectPrivateTelemetry(name: string, captured: string, identifiers: string[], amounts: string[]) {
  expectPrivateIdentifiers(name, captured, identifiers);
  expectPrivateAmounts(name, captured, amounts);
}

export function expectPrivateDecodedTraceAttributes(decoded: TraceExport, identifiers: string[], amounts: string[]) {
  const name = 'Decoded API trace attributes';
  const values = decoded.flatMap(({ resource, scopes }) => [
    ...Object.values(resource),
    ...scopes.flatMap(({ spans }) => spans.flatMap(({ attributes }) => Object.values(attributes))),
  ]);

  expectPrivateIdentifiers(name, values.join('\n'), identifiers);
  expectPrivateAmounts(name, values.filter((value) => typeof value === 'string').join('\n'), amounts);
}

// The fixture can append another record while this reader is taking a snapshot.
const completeLines = (capture: string) => capture.split('\n').slice(0, -1).filter(Boolean);

async function readRuntimeSync(directory: string): Promise<VaultResponse[]> {
  const capture = await readFile(join(directory, 'sync-responses.jsonl'), 'utf8');

  return completeLines(capture).map((line) => vaultResponse.parse(JSON.parse(line)));
}

async function readJourneyTelemetry(files: string[]) {
  const [stdout, stderr, exports] = await Promise.all(files.map((file) => readFile(file, 'utf8')));

  try {
    const traces = completeLines(exports).map((line) => Buffer.from(z.string().parse(JSON.parse(line)), 'base64'));
    const records = [
      ...completeLines(stdout),
      ...completeLines(stderr).filter((line) => line.trimStart().startsWith('{')),
    ].map((line) => gatewayLog.parse(JSON.parse(line)));
    const decoded = traces.flatMap(decodeTraceExport);

    return { logs: `${stdout}\n${stderr}`, traces, records, spans: approvedSpans(decoded), decoded };
  } catch {
    // Parse errors can include untrusted attribute keys or log fields.
    throw new Error('Gateway capture does not match the telemetry schema');
  }
}

function missingGatewayTelemetry(
  { records, spans }: Awaited<ReturnType<typeof readJourneyTelemetry>>,
  responses: VaultResponse[],
) {
  return responses.filter(({ requestId, operation, status }) => {
    const matches = records.filter((record) => 'requestId' in record && record.requestId === requestId);
    const record = matches[0];

    return (
      matches.length !== 1 ||
      !('traceId' in record) ||
      record.event !== 'http.request' ||
      record.status !== status ||
      spans.filter(
        (span) =>
          span.traceId === record.traceId &&
          span.spanId === record.spanId &&
          span.name === 'http.request' &&
          span.attributes['operation'] === operation &&
          span.attributes['http.response.status_code'] === status,
      ).length !== 1
    );
  });
}

const vaultRoutes = [
  ['/sync/push', 'vault.sync.push'],
  ['/sync/pull', 'vault.sync.pull'],
  ['/devices/revoke', 'vault.devices.revoke'],
] as const;

export function captureVaultResponses(page: Page, origin: string) {
  const responses: VaultResponse[] = [];
  const record = (response: Response) => {
    const url = new URL(response.url());
    const route = vaultRoutes.find(([path]) => url.pathname.endsWith(path));

    if (url.origin === origin && route) {
      responses.push({ requestId: response.headers()['x-request-id'], operation: route[1], status: response.status() });
    }
  };

  page.on('response', record);

  return { responses, stop: () => page.off('response', record) };
}

// Allow for the gateway's 1-second batch delay and 750ms export timeout.
const gatewayDrainInterval = 2000;

export async function waitForJourneyTelemetry(browserResponses: VaultResponse[], runtimeDirectory: string) {
  await delay(gatewayDrainInterval);

  const runtimeResponses = await readRuntimeSync(runtimeDirectory);
  const expected = [...browserResponses, ...runtimeResponses].map((response) => vaultResponse.parse(response));
  const successes = (responses: VaultResponse[]) =>
    new Set(responses.filter(({ status }) => status >= 200 && status < 300).map(({ operation }) => operation));

  expect(successes(browserResponses)).toEqual(new Set(['vault.sync.push', 'vault.sync.pull', 'vault.devices.revoke']));
  expect(successes(runtimeResponses)).toEqual(new Set(['vault.sync.push', 'vault.sync.pull']));
  expect(new Set(expected.map(({ requestId }) => requestId)).size).toBe(expected.length);

  const directory = process.env['E2E_TELEMETRY_DIR']!;
  const files = [gatewayCaptureFiles.stdout, gatewayCaptureFiles.stderr, gatewayCaptureFiles.traces].map((name) =>
    join(directory, name),
  );

  await expect
    .poll(
      async () => {
        const capture = await readJourneyTelemetry(files);

        return missingGatewayTelemetry(capture, expected);
      },
      { timeout: 15_000, message: 'Gateway telemetry for journey responses' },
    )
    .toEqual([]);

  // A later export (such as a keepalive from the closing browser) can follow the expected spans.
  await delay(gatewayDrainInterval);

  // The scan covers exports within the drain window. The strict span schema checks numeric bounds independently.
  const snapshot = await readJourneyTelemetry(files);

  expect(missingGatewayTelemetry(snapshot, expected), 'Gateway telemetry for journey responses').toEqual([]);

  const { records, logs, traces, decoded } = snapshot;
  const log = records.find((record) => 'requestId' in record && record.requestId === expected[0].requestId);
  const seededAmount = '743291';
  const httpAttributes = {
    operation: 'vault.sync.push',
    outcome: 'success',
    feature: 'vault',
    'error.category': 'none',
  };
  const performanceAttributes = {
    operation: 'frontend.performance',
    outcome: 'success',
    'frontend.application': 'web-app',
    'frontend.screen': 'dashboard',
  };
  const amountTrace = sampleTrace('http.request', { ...httpAttributes, amount: seededAmount });

  expect(approvedSpans(decodeTraceExport(sampleTrace('http.request', httpAttributes)))).toHaveLength(1);
  expect(() => approvedSpans(decodeTraceExport(amountTrace))).toThrow(/"keys":\s*\[\s*"amount"/);
  expect(() => gatewayLog.parse({ ...log, anotherField: 'session=synthetic-session-cookie' })).toThrow(/anotherField/);
  expect(() => expectPrivateIdentifiers('Sample API trace bytes', amountTrace, ['amount'])).toThrow(
    'Sample API trace bytes contains a private identifier',
  );
  expect(() => expectPrivateDecodedTraceAttributes(decodeTraceExport(amountTrace), [], [seededAmount])).toThrow(
    'Decoded API trace attributes contains a private amount',
  );

  for (const [key, inBounds, outOfBounds] of [
    ['frontend.performance.load', 200, Number(seededAmount)],
    ['frontend.performance.cls', 0.42, 11],
  ] as const) {
    const decodePerformance = (value: number) =>
      decodeTraceExport(sampleTrace('frontend.performance', { ...performanceAttributes, [key]: value }));
    const rejected = decodePerformance(outOfBounds);

    expect(approvedSpans(decodePerformance(inBounds))).toHaveLength(1);
    expect(() => approvedSpans(rejected)).toThrow('Invalid frontend performance measurements');
  }

  const timingAmount = '12683';

  for (const [name, attributes] of [
    ['frontend.flow', { feature: 'vault', flow: 'vault_unlock', outcome: 'success' }],
    ['frontend.vault.phase', { feature: 'vault', phase: 'first_verified_sync', outcome: 'success' }],
  ] as const) {
    const timing = decodeTraceExport(sampleTrace(name, { ...attributes, duration_ms: Number(timingAmount) }));
    const outOfBounds = decodeTraceExport(sampleTrace(name, { ...attributes, duration_ms: 3_600_001 }));

    expect(approvedSpans(timing)).toHaveLength(1);
    expect(() => approvedSpans(outOfBounds)).toThrow();
    expectPrivateDecodedTraceAttributes(timing, [], [timingAmount]);
    expect(() => expectPrivateDecodedTraceAttributes(timing, [timingAmount], [])).toThrow(
      'Decoded API trace attributes contains a private identifier',
    );
  }

  const newReports = [
    ['frontend.usage', { feature: 'site', event: 'site_opened' }],
    [
      'realtime.operation',
      { feature: 'realtime', operation: 'realtime.session.subscribe', outcome: 'success', 'error.category': 'none' },
    ],
    [
      'frontend.product.flow',
      { feature: 'budgets', flow: 'budget', phase: 'save', outcome: 'success', duration_ms: 14 },
    ],
    ['frontend.product.usage', { feature: 'budgets', flow: 'budget', event: 'finished' }],
    ['agent.runtime', { feature: 'mcp', name: 'nive_summary', outcome: 'rejected', duration_ms: 15 }],
    [
      'http.request',
      {
        feature: 'household',
        operation: 'household.invite.create',
        outcome: 'success',
        'error.category': 'none',
        'http.response.status_code': 201,
      },
    ],
    [
      'http.request',
      {
        feature: 'runtime',
        operation: 'telemetry.runtime',
        outcome: 'success',
        'error.category': 'none',
        'http.response.status_code': 202,
      },
    ],
  ] as const;

  for (const [name, attributes] of newReports) {
    const report = decodeTraceExport(sampleTrace(name, attributes));
    const extraField = decodeTraceExport(sampleTrace(name, { ...attributes, private_field: 'synthetic' }));

    expect(approvedSpans(report)).toHaveLength(1);
    expect(() => approvedSpans(extraField)).toThrow(/private_field/);
  }

  for (const [grouped, full, partial] of [
    ['1,895.27', '189527', '89527'],
    ['-1,895.27', '-189527', '89527'],
    ['743,291', seededAmount, '291'],
  ]) {
    expect(() => expectPrivateTelemetry('Sample runtime diagnostics', `MXN ${grouped}`, [], [full])).toThrow(
      'Sample runtime diagnostics contains a private amount',
    );
    expectPrivateTelemetry('Sample runtime diagnostics', `MXN ${grouped}`, [], [partial]);
  }

  expect(() =>
    expectPrivateTelemetry('Sample runtime diagnostics', 'Balance is MXN 7,432.91.', [], [seededAmount]),
  ).toThrow('Sample runtime diagnostics contains a private amount');

  return { logs, traces, decoded };
}

function sampleTrace(name: keyof typeof spanAttributes, attributes: Record<string, string | number>) {
  const field = (number: number, value: string | Uint8Array) => {
    const writer = new BinaryWriter().tag(number, WireType.LengthDelimited);

    return (typeof value === 'string' ? writer.string(value) : writer.bytes(value)).finish();
  };
  const attribute = (number: number, key: string, value: Uint8Array) =>
    field(number, Buffer.concat([field(1, key), field(2, value)]));
  const resource = Buffer.concat([
    attribute(1, 'service.name', field(1, 'web-gateway')),
    attribute(1, 'service.version', field(1, '0.1.0')),
    attribute(1, 'deployment.environment.name', field(1, 'test')),
  ]);
  const scope = Buffer.concat([field(1, 'visomi-stack.operational'), field(2, '0.1.0')]);
  const span = Buffer.concat([
    field(1, Buffer.alloc(16, 1)),
    field(2, Buffer.alloc(8, 1)),
    field(5, name),
    ...Object.entries(attributes).map(([key, value]) =>
      attribute(
        9,
        key,
        typeof value === 'string' ? field(1, value) : new BinaryWriter().tag(4, WireType.Bit64).double(value).finish(),
      ),
    ),
    field(15, new Uint8Array()),
  ]);

  return Buffer.from(
    field(1, Buffer.concat([field(1, resource), field(2, Buffer.concat([field(1, scope), field(2, span)]))])),
  );
}
