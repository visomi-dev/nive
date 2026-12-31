import { type PdfReadResult } from './lib/pdf-contract';
import { runPdfChild } from './lib/run-pdf-child';

export type { PdfReadResult, PdfTextRun } from './lib/pdf-contract';
export { pdfLimits } from './lib/pdf-limits';
export { reconcileStatement, type StatementReconciliation } from './lib/reconcile-statement';

export function readPdf(bytes: Uint8Array, { signal }: { signal: AbortSignal }): Promise<PdfReadResult> {
  return runPdfChild(
    new URL('./pdf-isolate', import.meta.url),
    new URL('./pdf-child.js', import.meta.url),
    bytes,
    signal,
  );
}
