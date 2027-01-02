// VIS-746 owns encryption and upload of originals.
export type InvoiceOriginals = {
  keep: (invoice: { folio: string; bytes: ArrayBuffer; movementId?: string }, signal: AbortSignal) => Promise<void>;
};
