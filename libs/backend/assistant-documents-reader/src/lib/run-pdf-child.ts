import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { pdfResult, type PdfReadResult } from './pdf-contract';
import { pdfLimits } from './pdf-limits';

const heapExhaustion = /^FATAL ERROR: .* - JavaScript heap out of memory\n/m;
const allocationFailure = /^RangeError: (?:Failed to allocate memory|Array buffer allocation failed)\n/m;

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
      return { status: 'unavailable' };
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
      { env: { NODE_V8_COVERAGE: '' }, stdio: ['pipe', 'pipe', 'pipe'] },
    );

    const result = await new Promise<PdfReadResult>((resolve) => {
      const chunks: Uint8Array[] = [];
      let size = 0;
      let interrupted: PdfReadResult | undefined;
      let diagnosticTail = '';
      let heapExhausted = false;
      let allocationFailed = false;

      function stop(status: 'timeout' | 'too_large' | 'unavailable') {
        if (interrupted) {
          return;
        }

        interrupted = { status };
        child.kill('SIGKILL');
        child.stdin.destroy();
      }

      function abort() {
        if (child.exitCode === null && child.signalCode === null) {
          stop('timeout');
        }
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

      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        const diagnostic = diagnosticTail + chunk;

        // Match runtime diagnostics across chunks without retaining or logging stderr.
        heapExhausted ||= heapExhaustion.test(diagnostic);
        allocationFailed ||= allocationFailure.test(diagnostic);
        diagnosticTail = diagnostic.slice(Math.max(diagnostic.lastIndexOf('\n') + 1, diagnostic.length - 256));
      });

      // The exit status explains why a child closed stdin before the input drained.
      child.stdin.on('error', () => undefined);
      child.stdout.on('error', () => stop('unavailable'));
      child.stderr.on('error', () => stop('unavailable'));
      child.on('error', () => {
        interrupted ??= { status: 'unavailable' };
      });
      child.once('close', (code, exitSignal) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);

        if (interrupted) {
          resolve(interrupted);

          return;
        }

        // The launcher execs Node, so V8's abort arrives as a signal, not an exit code.
        if (code !== 0 || exitSignal) {
          const memoryLimit = (exitSignal === 'SIGABRT' && heapExhausted) || (code === 1 && allocationFailed);

          resolve({ status: memoryLimit ? 'too_large' : 'unavailable' });

          return;
        }

        try {
          const parsed = pdfResult.safeParse(JSON.parse(Buffer.concat(chunks, size).toString('utf8')));

          resolve(parsed.success ? parsed.data : { status: 'unavailable' });
        } catch {
          resolve({ status: 'unavailable' });
        }
      });
      child.stdin.end(bytes);
    });

    return result;
  } catch {
    return { status: 'unavailable' };
  }
}
