import { z } from 'zod';

import { pdfLimits } from './pdf-limits';

const run = z.object({
  text: z.string(),
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
  lineBreakAfter: z.boolean(),
});

const pageNumber = z.number().int().min(1).max(pdfLimits.pages);
const page = z.discriminatedUnion('status', [
  z.object({ status: z.literal('text'), pageNumber, width: z.number(), height: z.number(), runs: z.array(run) }),
  z.object({ status: z.literal('scanned'), pageNumber }),
]);

export const pdfResult = z.discriminatedUnion('status', [
  z.object({
    status: z.enum(['text', 'scanned']),
    pages: z.array(page).min(1).max(pdfLimits.pages),
    scannedParts: z
      .array(
        z.object({ pageNumbers: z.array(pageNumber).min(1).max(pdfLimits.partPages), pdfBase64: z.string().min(1) }),
      )
      .max(Math.ceil(pdfLimits.pages / pdfLimits.partPages)),
  }),
  z.object({ status: z.enum(['password', 'damaged', 'too_long', 'too_large', 'timeout', 'unavailable']) }),
]);

export type PdfReadResult = z.infer<typeof pdfResult>;
export type PdfTextRun = z.infer<typeof run>;
