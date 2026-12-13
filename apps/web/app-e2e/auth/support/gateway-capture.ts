import { appendFileSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';

import { gatewayLifecycleEvents } from './auth-fixture-config';

export function captureGatewayOutput(source: Readable, capture: FileHandle, failed: () => void): void {
  // Gateway output stays in the private capture until the privacy scan reads it.
  source.on('error', failed);
  source.on('data', (chunk: Buffer) => {
    try {
      appendFileSync(capture.fd, chunk);
    } catch {
      failed();
    }
  });
}

export function watchGatewayLifecycle(stdout: Readable) {
  let lastEvent: (typeof gatewayLifecycleEvents)[number] | 'none' = 'none';
  const lines = createInterface({ input: stdout, crlfDelay: Infinity });

  // The capture's stream error handler owns fixture shutdown.
  lines.on('error', () => undefined);
  lines.on('line', (line) => {
    try {
      const record = JSON.parse(line) as { service?: unknown; msg?: unknown; event?: unknown } | null;

      if (record?.service === 'web-gateway' && record.msg === record.event) {
        lastEvent = gatewayLifecycleEvents.find((event) => event === record.event) ?? lastEvent;
      }
    } catch {
      // Only structured gateway lifecycle records contribute to the diagnostic.
    }
  });

  return () => lastEvent;
}
