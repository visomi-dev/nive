import { getDocument, PasswordException, Util, type PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';

import type { PdfReadResult, PdfTextRun } from './lib/pdf-contract';
import { pdfLimits } from './lib/pdf-limits';

class OutputLimit extends Error {}

function failure(error: unknown, status: 'damaged' | 'unavailable'): PdfReadResult {
  // PDF.js can wrap an allocation RangeError while preserving its message.
  const allocationFailed =
    error instanceof Error &&
    (error instanceof RangeError || error.name === 'UnknownErrorException') &&
    (error.message === 'Failed to allocate memory' || error.message === 'Array buffer allocation failed');

  return { status: error instanceof OutputLimit || allocationFailed ? 'too_large' : status };
}

async function pageRuns(page: PDFPageProxy, spend: (bytes: number) => void) {
  const viewport = page.getViewport({ scale: 1 });
  const reader = page.streamTextContent({ disableNormalization: true }).getReader();
  const runs: PdfTextRun[] = [];

  try {
    while (true) {
      const { done, value }: { done: boolean; value?: Awaited<ReturnType<PDFPageProxy['getTextContent']>> } =
        await reader.read();

      if (done || !value) {
        break;
      }

      for (const item of value.items.filter((entry) => 'str' in entry)) {
        const transform = Util.transform(viewport.transform, item.transform);
        const run = {
          text: item.str,
          x: transform[4],
          y: transform[5],
          width: item.width * page.userUnit,
          height: item.height * page.userUnit,
          lineBreakAfter: item.hasEOL,
        };

        spend(Buffer.byteLength(JSON.stringify(run)) + 1);
        runs.push(run);
      }
    }
  } finally {
    reader.releaseLock();
  }

  return { runs, width: viewport.width, height: viewport.height };
}

async function read(bytes: Uint8Array): Promise<PdfReadResult> {
  const task = getDocument({
    data: bytes,
    useWorkerFetch: false,
    useWasm: false,
    useSystemFonts: false,
    disableFontFace: true,
    disableRange: true,
    disableStream: true,
    disableAutoFetch: true,
    enableXfa: false,
    stopAtErrors: true,
    verbosity: 0,
  });

  try {
    const pdf = await task.promise;

    if (pdf.numPages > pdfLimits.pages) {
      return { status: 'too_long' };
    }

    const pages: Extract<PdfReadResult, { pages: unknown }>['pages'] = [];
    const scanPages: number[] = [];
    let remainingText: number = pdfLimits.textBytes;

    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const { runs, width, height } = await pageRuns(page, (bytesUsed) => {
        remainingText -= bytesUsed;

        if (remainingText < 0) {
          throw new OutputLimit();
        }
      });

      page.cleanup();

      if (runs.some((run) => run.text.trim().length > 0)) {
        pages.push({ status: 'text', pageNumber, width, height, runs });
      } else {
        pages.push({ status: 'scanned', pageNumber });
        scanPages.push(pageNumber);
      }
    }

    const scannedParts: Extract<PdfReadResult, { pages: unknown }>['scannedParts'] = [];
    // Leave room for text, page descriptors and JSON framing before encoding any part.
    let partBudget = pdfLimits.outputBytes - pdfLimits.textBytes - 64 * 1024;

    for (let start = 0; start < scanPages.length; start += pdfLimits.partPages) {
      const pageNumbers = scanPages.slice(start, start + pdfLimits.partPages);
      const part = await pdf.extractPages([{ document: null, includePages: pageNumbers.map((number) => number - 1) }]);

      if (!part?.length) {
        return { status: 'damaged' };
      }

      partBudget -= Math.ceil(part.length / 3) * 4;

      if (partBudget < 0) {
        return { status: 'too_large' };
      }

      scannedParts.push({
        pageNumbers,
        pdfBase64: Buffer.from(part.buffer, part.byteOffset, part.byteLength).toString('base64'),
      });
    }

    return { status: pages.length === scanPages.length ? 'scanned' : 'text', pages, scannedParts };
  } catch (error) {
    if (error instanceof PasswordException) {
      return { status: 'password' };
    }

    return failure(error, 'damaged');
  } finally {
    await task.destroy();
  }
}

async function main(): Promise<PdfReadResult> {
  let size = 0;
  const chunks: Buffer[] = [];

  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    size += chunk.length;

    if (size > pdfLimits.inputBytes) {
      return { status: 'too_large' };
    }

    chunks.push(chunk);
  }

  return read(Uint8Array.from(Buffer.concat(chunks, size)));
}

const result = await main().catch((error: unknown) => failure(error, 'unavailable'));
const json = JSON.stringify(result);

process.stdout.write(Buffer.byteLength(json) <= pdfLimits.outputBytes ? json : '{"status":"too_large"}');
