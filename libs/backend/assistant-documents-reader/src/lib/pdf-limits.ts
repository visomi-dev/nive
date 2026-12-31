export const pdfLimits = {
  inputBytes: 12 * 1024 * 1024,
  outputBytes: 24 * 1024 * 1024,
  textBytes: 2 * 1024 * 1024,
  pages: 150,
  partPages: 15,
  timeoutMs: 10_000,
} as const;
