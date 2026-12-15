export const syntheticFailureTraceId = 'b'.repeat(32);
export const syntheticHouseholdFailureTraceId = 'f'.repeat(32);
export const syntheticTraceMarker = 'SYNTHETIC_JAEGER_PRIVATE_MARKER';

const httpTraceIds = {
  'observability.example': ['a'.repeat(32), syntheticFailureTraceId],
  'household.invite.create': ['e'.repeat(32), syntheticHouseholdFailureTraceId],
};
const flowTraceIds = ['c'.repeat(32), 'd'.repeat(32)];
const stringAttribute = (key: string, stringValue: string) => ({ key, value: { stringValue } });

export function syntheticJaegerTrace(
  operation: string,
  start = Date.now() - 1_000,
  httpOperation: keyof typeof httpTraceIds = 'observability.example',
) {
  const http = operation === 'http.request';
  const traceIds = http ? httpTraceIds[httpOperation] : flowTraceIds;
  const failedOutcome = http ? 'rejected' : 'error';
  const attributes = http
    ? [stringAttribute('operation', httpOperation)]
    : [stringAttribute('flow', 'telemetry_example'), { key: 'duration_ms', value: { intValue: '121' } }];

  return {
    result: {
      resourceSpans: [
        {
          resource: { attributes: [stringAttribute('service.name', 'web-gateway')] },
          scopeSpans: [
            {
              spans: [1, 2].map((index) => ({
                name: operation,
                traceId: traceIds[index - 1],
                spanId: String(index).repeat(16),
                startTimeUnixNano: `${start + index}000000`,
                endTimeUnixNano: `${start + (index === 1 ? 21 : 102)}000000`,
                attributes: [
                  ...attributes,
                  stringAttribute('outcome', index === 1 ? 'success' : failedOutcome),
                  stringAttribute('url.full', `https://example.test/${syntheticTraceMarker}`),
                  stringAttribute('user.email', `${syntheticTraceMarker}@example.test`),
                ],
                status: { message: syntheticTraceMarker },
              })),
            },
          ],
        },
      ],
    },
  };
}
