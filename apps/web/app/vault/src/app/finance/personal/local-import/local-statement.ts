import { signal } from '@angular/core';
import {
  csvDelimiter,
  currency,
  fileColumnMapping,
  importDateFormat,
  importThousands,
  mapImportTable,
  readImportCsv,
  readImportWorkbook,
  sha256,
  type ImportTable,
} from '@nive/finance';

import { readImportError } from './local-import-errors';

const columns = ['date', 'kind', 'amount', 'debit', 'credit', 'currency', 'note', 'reference'] as const;

export class LocalStatement {
  private digest: string | null = null;

  readonly csvText = signal<string | null>(null);
  readonly ambiguousDelimiter = signal(false);
  readonly tables = signal<ImportTable[] | null>(null);
  readonly sheet = signal(0);

  readonly dateFormats = importDateFormat.options;
  readonly currencies = currency.options;
  readonly fields = columns;
  readonly fieldLabels = {
    date: $localize`:@@personalMovementDate:Date`,
    kind: $localize`:@@personalMovementKind:Movement type`,
    debit: $localize`:@@importDebitColumn:Debit column`,
    credit: $localize`:@@importCreditColumn:Credit column`,
    amount: $localize`:@@personalMovementAmount:Amount`,
    currency: $localize`:@@personalAccountCurrency:Currency`,
    note: $localize`:@@personalMovementNote:Note`,
    reference: $localize`:@@onboardingReference:Reference`,
  };

  clear(): void {
    this.digest = null;
    this.csvText.set(null);
    this.ambiguousDelimiter.set(false);
    this.tables.set(null);
    this.sheet.set(0);
  }

  readCsv(value: string): string | null {
    const text = this.csvText();

    if (text === null) {
      return null;
    }

    this.tables.set(null);
    this.ambiguousDelimiter.set(false);

    try {
      this.tables.set([readImportCsv(text, csvDelimiter.safeParse(value).data)]);
    } catch (error) {
      if (error instanceof Error && error.message === 'file_delimiter_ambiguous') {
        this.ambiguousDelimiter.set(true);
      } else {
        return readImportError(error).message;
      }
    }

    return null;
  }

  async read(file: File, format: 'csv' | 'xlsx', current: () => boolean): Promise<string | null> {
    const buffer = await file.arrayBuffer();
    const digest = await sha256(buffer);

    if (!current()) {
      return null;
    }

    if (format === 'csv') {
      this.digest = digest;
      this.csvText.set(new TextDecoder('utf-8', { fatal: true }).decode(buffer));

      return this.readCsv('');
    }

    const tables = await readImportWorkbook(buffer);

    if (!tables.length) {
      throw new Error('file_table_invalid');
    }

    if (current()) {
      this.digest = digest;
      this.tables.set(tables);
    }

    return null;
  }

  map(form: HTMLFormElement) {
    const table = this.tables()?.[this.sheet()];
    const digest = this.digest;

    if (!table || !digest) {
      return;
    }

    const data = new FormData(form);
    const indices = Object.fromEntries(
      columns.flatMap((field) => {
        const selected = Number(data.get(field));

        return selected >= 0 ? [[field, selected]] : [];
      }),
    );
    const fixed = currency.safeParse(data.get('fixedCurrency')).data;
    const mapping = fileColumnMapping.parse({
      ...indices,
      ...(fixed && { currency: undefined, fixedCurrency: fixed }),
      dateFormat: data.get('dateFormat'),
      decimal: data.get('decimal'),
      thousands: importThousands.safeParse(data.get('thousands')).data,
    });

    return { rows: mapImportTable(table, mapping), digest };
  }
}
