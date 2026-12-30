import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { pdfResult, type PdfReadResult } from './pdf-contract';
import { pdfLimits } from './pdf-limits';

export async function runPdfChild(
  launcher: URL,
  entry: URL,
  bytes: Uint8Array,
  signal: AbortSignal,
  timeoutMs: number = pdfLimits.timeoutMs,
): Promise<PdfReadResult> {
  if (signal.aborted) {
    return { status: 'timeout' };
  }

  if (bytes.byteLength > pdfLimits.inputBytes) {
    return { status: 'too_large' };
  }

  try {
    const pdfPackage = findPackageJSON('pdfjs-dist', entry);

    if (!pdfPackage) {
      return { status: 'damaged' };
    }

    const packageDir = dirname(pdfPackage);
    const child = spawn(
      fileURLToPath(launcher),
      [
        process.execPath,
        '--permission',
        '--preserve-symlinks',
        '--preserve-symlinks-main',
        `--allow-fs-read=${fileURLToPath(new URL('.', entry))}`,
        `--allow-fs-read=${packageDir}/`,
        `--allow-fs-read=${realpathSync(packageDir)}/`,
        '--jitless',
        '--disallow-code-generation-from-strings',
        '--max-old-space-size=96',
        fileURLToPath(entry),
      ],
      { env: { NODE_V8_COVERAGE: '' }, stdio: ['pipe', 'pipe', 'ignore'] },
    );

    const result = await new Promise<PdfReadResult>((resolve) => {
      const chunks: Uint8Array[] = [];
      let size = 0;
      let interrupted: PdfReadResult | undefined;

      function stop(status: 'timeout' | 'too_large' | 'damaged') {
        if (interrupted) {
          return;
        }

        interrupted = { status };
        child.kill('SIGKILL');
        child.stdin.destroy();
      }

      function abort() {
        stop('timeout');
      }

      const timer = setTimeout(abort, timeoutMs);

      signal.addEventListener('abort', abort, { once: true });

      child.stdout.on('data', (chunk: Buffer) => {
        if (interrupted) {
          return;
        }

        size += chunk.length;

        if (size > pdfLimits.outputBytes) {
          stop('too_large');
        } else {
          chunks.push(chunk);
        }
      });

      // A fast failure in the child can close its end before the input write drains.
      child.stdin.on('error', () => stop('damaged'));
      child.stdout.on('error', () => stop('damaged'));
      child.on('error', () => {
        interrupted ??= { status: 'damaged' };
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);

        if (interrupted || code !== 0) {
          resolve(interrupted ?? { status: 'damaged' });

          return;
        }

        try {
          const parsed = pdfResult.safeParse(JSON.parse(Buffer.concat(chunks, size).toString('utf8')));

          resolve(parsed.success ? parsed.data : { status: 'damaged' });
        } catch {
          resolve({ status: 'damaged' });
        }
      });
      child.stdin.end(bytes);
    });

    return result;
  } catch {
    return { status: 'damaged' };
  }
}
