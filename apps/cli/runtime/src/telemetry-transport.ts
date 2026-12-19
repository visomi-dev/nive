import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

import { accountOrigin } from './account-client';
import { doNotTrack, runtimeTelemetryEnabled } from './telemetry-consent';

import { runtimeActivitySchema, runtimeTelemetryPath } from '@visomi-stack/web-shared-observability';

export async function sendRuntimeActivity(directory: string, activity: unknown): Promise<void> {
  if (doNotTrack()) {
    return;
  }

  const enabled = await runtimeTelemetryEnabled(directory);

  if (!enabled || doNotTrack()) {
    return;
  }

  const parsed = runtimeActivitySchema.safeParse(activity);

  if (!parsed.success) {
    return;
  }

  const origin = accountOrigin(process.env['NIVE_WEB_ORIGIN'] ?? 'http://vault.nive.localhost:8080');
  const endpoint = new URL(`/api${runtimeTelemetryPath}`, origin);
  const request = endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
  const body = JSON.stringify(parsed.data);

  const outbound = request(
    endpoint,
    {
      method: 'POST',
      agent: false,
      signal: AbortSignal.timeout(1_000),
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    },
    (response) => {
      response.destroy();
    },
  );

  outbound.on('error', () => undefined);
  outbound.end(body);
}
