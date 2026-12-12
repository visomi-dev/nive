import { appendFileSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type { Readable } from 'node:stream';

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
