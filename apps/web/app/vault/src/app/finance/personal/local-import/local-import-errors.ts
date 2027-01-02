import { VaultError } from '@visomi-stack/shared-db';

import { vaultMessage } from '../../../shared/vault/vault-messages';

const fileImportError = $localize`:@@importLocalError:We couldn’t read this file. Choose a CSV, XLSX, or invoice XML file and try again.`;
const fileSizeError = $localize`:@@importLocalFileSize:This file is too large. Choose a file up to 5 MB.`;
const fileRowsError = $localize`:@@importLocalFileRows:You can import up to 2,000 data rows at a time. Split the file and keep the column headers in each part.`;
const cfdiAllocationsError = $localize`:@@importLocalCfdiAllocations:This payment complement covers more than 50 invoice allocations. Choose a payment complement with 50 or fewer allocations.`;
const fileMappingError = $localize`:@@importLocalMapping:We couldn’t review these rows. Check which columns you assigned and try again.`;
const fileSaveError = () => $localize`:@@importLocalSave:We couldn’t save this import. Try saving again.`;
const fileSaveLocked = $localize`:@@importLocalSaveLocked:Unlock your vault to save this import.`;
const mixedSelection = $localize`:@@importMixedSelection:You selected invoices and a bank statement at the same time. Import them separately.`;
const statementSelection = $localize`:@@importStatementSelection:Choose your invoices together or one bank statement on its own.`;
const invoiceCount = $localize`:@@importInvoiceCountLimit:Choose up to 8 invoices at a time.`;
const invoiceBytes = $localize`:@@importInvoiceBytesLimit:Choose invoices that add up to 5 MB or less.`;
const invoiceGroups = $localize`:@@importInvoiceGroupsLimit:This selection needs more than 8 account groups. Choose fewer invoices at a time.`;
const fileReadErrors = new Map([
  ['size_limit', fileSizeError],
  ['file_mixed_selection', mixedSelection],
  ['file_statement_selection', statementSelection],
  ['file_invoice_count', invoiceCount],
  ['file_invoice_bytes', invoiceBytes],
  ['file_invoice_groups', invoiceGroups],
  ['file_format_invalid', fileImportError],
  ['file_table_invalid', fileImportError],
  ['file_delimiter_ambiguous', fileImportError],
  ['file_xml_invalid', fileImportError],
  ['file_cfdi_invalid', fileImportError],
  ['file_cfdi_allocations_limit', cfdiAllocationsError],
  ['file_rows_limit', fileRowsError],
]);

export function readImportError(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  const message = fileReadErrors.get(code);

  return message ? { code, message } : { code: 'unexpected', message: fileImportError };
}

export function mapImportError(error: unknown): string {
  return error instanceof Error && error.message === 'file_rows_limit' ? fileRowsError : fileMappingError;
}

export function saveImportError(error: unknown): string {
  if (error instanceof VaultError) {
    return error.code === 'locked' ? fileSaveLocked : vaultMessage(error.code, fileSaveError);
  }

  if (error instanceof Error && error.message === 'import_opening_limit') {
    return $localize`:@@importOpeningLimit:The adjusted starting balance is too large. Review these payments with the balance option turned off.`;
  }

  return fileSaveError();
}
