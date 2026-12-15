export const syntheticFailureTraceId = 'b'.repeat(32);
export const syntheticHouseholdFailureTraceId = 'f'.repeat(32);
export const syntheticTraceMarker = 'SYNTHETIC_JAEGER_PRIVATE_MARKER';

const httpTraceIds = {
  'observability.example': ['a'.repeat(32), syntheticFailureTraceId],
  'household.invite.create': ['e'.repeat(32), syntheticHouseholdFailureTraceId],
};
const activityTraceIds = {
  'agent.runtime': ['5'.repeat(32), '6'.repeat(32)],
  'frontend.product.flow': ['1'.repeat(32), '2'.repeat(32)],
  'frontend.product.usage': ['3'.repeat(32), '4'.repeat(32)],
  'frontend.flow': ['c'.repeat(32), 'd'.repeat(32)],
};
const stringAttribute = (key: string, stringValue: string) => ({ key, value: { stringValue } });

export function syntheticJaegerTrace(
  operation: string,
  start = Date.now() - 1_000,
  httpOperation: keyof typeof httpTraceIds = 'observability.example',
) {
  const http = operation === 'http.request';
  const activity = operation as keyof typeof activityTraceIds;
  const traceIds = http
    ? httpTraceIds[httpOperation]
    : (activityTraceIds[activity] ?? activityTraceIds['frontend.flow']);
  const failedOutcome = http ? 'rejected' : 'error';
  const browserDuration = { key: 'duration_ms', value: { intValue: '121' } };

  function attributes(index: number) {
    const outcome = stringAttribute('outcome', index === 1 ? 'success' : failedOutcome);

    switch (operation) {
      case 'agent.runtime':
        return [stringAttribute('name', 'accounts list'), outcome, browserDuration];
      case 'http.request':
        return [stringAttribute('operation', httpOperation), outcome];
      case 'frontend.product.flow':
        return [stringAttribute('flow', 'onboarding'), stringAttribute('phase', 'goal'), outcome, browserDuration];
      case 'frontend.product.usage':
        return [
          stringAttribute('feature', 'onboarding'),
          stringAttribute('event', index === 1 ? 'opened' : 'finished'),
        ];
      default:
        return [stringAttribute('flow', 'telemetry_example'), outcome, browserDuration];
    }
  }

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
                  ...attributes(index),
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
