import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import { expect, type Page, type Response } from '@playwright/test';
import { z } from 'zod';

import { gatewayCaptureFiles } from './auth-fixture-config';
import { decodeTraceExport } from './otlp';

import { isHttpOperation } from '@visomi-stack/web-backend-shared';
import {
  applications,
  browserErrorCodes,
  browserErrorKinds,
  browserPerformanceMetrics,
  isBrowserActivity,
  screens,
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
  event: z.enum(['http.request', 'job.execute', 'frontend.error', 'frontend.performance']),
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
  event: z.enum(['runtime.started', 'runtime.stopped', 'runtime.failed']),
  msg: z.string(),
  code: z.enum(['none', 'startup_failed', 'shutdown_failed', 'shutdown_timeout']),
});

const gatewayLog = z.union([completion, lifecycle]).refine((record) => record.msg === record.event);

const spanAttributes = {
  'http.request': z.strictObject({
    operation: z.union([z.literal('http.request'), z.custom(isHttpOperation)]),
    outcome: outcomeSchema,
    'http.response.status_code': statusSchema.optional(),
  }),
  'job.execute': z.strictObject({ operation: z.literal('job.execute'), outcome: outcomeSchema }),
  'frontend.error': z.strictObject({
    operation: z.literal('frontend.error'),
    outcome: z.literal('client_error'),
    'frontend.application': z.enum(applications),
    'frontend.error.code': z.enum(browserErrorCodes),
    'frontend.error.kind': z.enum(browserErrorKinds),
    'frontend.screen': z.enum(screens),
    'frontend.release': z.string().regex(/^[a-f\d]{64}$/),
    'code.asset': z
      .string()
      .regex(/^[a-f\d]{64}$/)
      .optional(),
    'code.line': z.int().positive().optional(),
    'code.column': z.int().positive().optional(),
  }),
  'frontend.performance': z.strictObject({
    operation: z.literal('frontend.performance'),
    outcome: z.literal('success'),
    'frontend.application': z.enum(applications),
    'frontend.screen': z.enum(screens),
    ...Object.fromEntries(
      browserPerformanceMetrics.map((metric) => [
        `frontend.performance.${metric}`,
        z.number().nonnegative().optional(),
      ]),
    ),
  }),
  'frontend.flow': z
    .strictObject({
      flow: z.string(),
      outcome: z.string(),
      duration_ms: z.number(),
    })
    .refine(({ flow, outcome, duration_ms }) =>
      isBrowserActivity({ kind: 'flow', flow, outcome, durationMs: duration_ms }),
    ),
  'frontend.vault.phase': z
    .strictObject({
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
  'auth.session.lost': z.strictObject({}),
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

function approvedSpans(payload: Buffer) {
  return decodeTraceExport(payload).flatMap((group) => {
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

// The fixture can append another record while this reader is taking a snapshot.
const completeLines = (capture: string) => capture.split('\n').slice(0, -1).filter(Boolean);

async function readRuntimeSync(directory: string): Promise<VaultResponse[]> {
  const capture = await readFile(join(directory, 'sync-responses.jsonl'), 'utf8');

  return completeLines(capture).map((line) => vaultResponse.parse(JSON.parse(line)));
}

async function readJourneyTelemetry() {
  const directory = process.env['E2E_TELEMETRY_DIR']!;
  const [stdout, stderr, exports] = await Promise.all([
    readFile(join(directory, gatewayCaptureFiles.stdout), 'utf8'),
    readFile(join(directory, gatewayCaptureFiles.stderr), 'utf8'),
    readFile(join(directory, gatewayCaptureFiles.traces), 'utf8'),
  ]);
  const traces = completeLines(exports).map((line) => Buffer.from(z.string().parse(JSON.parse(line)), 'base64'));
  const records = [
    ...completeLines(stdout),
    ...completeLines(stderr).filter((line) => line.trimStart().startsWith('{')),
  ].map((line) => gatewayLog.parse(JSON.parse(line)));
  const spans = traces.flatMap(approvedSpans);

  return { logs: `${stdout}\n${stderr}`, traces, records, spans };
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

export async function waitForJourneyTelemetry(browserResponses: VaultResponse[], runtimeDirectory: string) {
  const runtimeResponses = await readRuntimeSync(runtimeDirectory);
  const expected = [...browserResponses, ...runtimeResponses].map((response) => vaultResponse.parse(response));
  const successes = (responses: VaultResponse[]) =>
    new Set(responses.filter(({ status }) => status >= 200 && status < 300).map(({ operation }) => operation));

  expect(successes(browserResponses)).toEqual(new Set(['vault.sync.push', 'vault.sync.pull', 'vault.devices.revoke']));
  expect(successes(runtimeResponses)).toEqual(new Set(['vault.sync.push', 'vault.sync.pull']));
  expect(new Set(expected.map(({ requestId }) => requestId)).size).toBe(expected.length);

  let capture: Awaited<ReturnType<typeof readJourneyTelemetry>>;

  await expect
    .poll(
      async () => {
        const snapshot = await readJourneyTelemetry();

        capture = snapshot;

        return missingGatewayTelemetry(capture, expected);
      },
      { timeout: 10_000 },
    )
    .toEqual([]);

  const log = capture!.records.find((record) => 'requestId' in record && record.requestId === expected[0].requestId);
  const integer = new BinaryWriter().tag(3, WireType.Varint).int64(743291).finish();
  const forbidden = new BinaryWriter()
    .tag(1, WireType.LengthDelimited)
    .string('amount')
    .tag(2, WireType.LengthDelimited)
    .bytes(integer)
    .finish();
  const attribute = new BinaryWriter().tag(9, WireType.LengthDelimited).bytes(forbidden).finish();

  expect(approvedSpans(traceWithAttributes())).toHaveLength(1);
  expect(() => approvedSpans(traceWithAttributes([attribute]))).toThrow(/"keys":\s*\[\s*"amount"/);
  expect(() => gatewayLog.parse({ ...log, anotherField: 'session=synthetic-session-cookie' })).toThrow(/anotherField/);

  return { logs: capture!.logs, traces: capture!.traces };
}

function traceWithAttributes(extra: Uint8Array[] = []) {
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
    field(5, 'http.request'),
    attribute(9, 'operation', field(1, 'vault.sync.push')),
    attribute(9, 'outcome', field(1, 'success')),
    field(15, new Uint8Array()),
    ...extra,
  ]);

  return Buffer.from(
    field(1, Buffer.concat([field(1, resource), field(2, Buffer.concat([field(1, scope), field(2, span)]))])),
  );
}
