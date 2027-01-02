import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, computed, inject, input, model, output, signal } from '@angular/core';
import {
  applyImportReconciliation,
  canonicalFinanceInput,
  csvDelimiter,
  currency,
  fileColumnMapping,
  importDateFormat,
  importFileFormat,
  importThousands,
  mapImportTable,
  maxImportFileBytes,
  ownerRfc,
  readImportCfdi,
  readImportCsv,
  readImportWorkbook,
  type ImportTable,
  importDigest,
  importInput,
  importReconciliationPlanDigest,
  LedgerMovementLimit,
  LedgerStorageLimit,
  localCalendarDate,
  sha256,
  type ImportBatch,
  type ImportReconciliationRowOptions,
  type ImportRow,
  type Ledger,
} from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';
import { Button, Loader, Disclosure, Field, Input, Select, Text } from '@nive/web-angular/ui';
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';

import { injectFinanceSaveFeedback } from '../../finance-save-notice';
import { ImportReview, type ApprovedImport } from '../import-review/import-review';
import { importCapacityMessage, ledgerChangeError } from '../ledger-changes';
import { LedgerStore } from '../ledger-store';

import { mapImportError, readImportError, saveImportError } from './local-import-errors';

const columns = ['date', 'kind', 'amount', 'debit', 'credit', 'currency', 'note', 'reference'] as const;
const reviewChanged = $localize`:@@importReviewChanged:Your data changed. Review the rows again before saving.`;
const readCfdiAgain = $localize`:@@importRereadCfdi:Your data changed. Select the XML file again to review it with your current RFC.`;
const parseCfdiXml = (text: string) => new DOMParser().parseFromString(text, 'application/xml');

type Proposal = {
  batch: ImportBatch;
  rowOptions: ImportReconciliationRowOptions[];
  before: Ledger;
  revision: number;
  current: () => boolean;
};

@Component({
  selector: 'app-local-import',
  imports: [ActionRow, Loader, Button, Disclosure, Field, Input, Select, Text, ImportReview, NgTemplateOutlet],
  templateUrl: './local-import.html',
})
export class LocalImport {
  private readonly store = inject(LedgerStore);
  private readonly destroyRef = inject(DestroyRef);

  private readonly invoice = signal<File | null>(null);

  protected readonly ready = this.store.ready;

  private readonly saveFeedback = injectFinanceSaveFeedback('personal', () => this.ready());

  private fileDigest: string | null = null;
  private queuedFile?: File;

  protected readonly csvText = signal<string | null>(null);
  protected readonly ambiguousDelimiter = signal(false);
  protected readonly tables = signal<ImportTable[] | null>(null);
  protected readonly sheet = signal(0);
  protected readonly skipped = signal(false);
  protected readonly rfcStatus = signal<'saved' | 'invalid' | 'error' | null>(null);
  protected readonly proposal = signal<Proposal | null>(null);
  protected readonly filePicker = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly duplicate = signal(false);
  protected readonly saved = signal(false);
  protected readonly fileReading = signal(false);
  protected readonly fileName = signal('');

  protected readonly invoiceSelected = computed(() => this.invoice() !== null);

  protected readonly dateFormats = importDateFormat.options;
  protected readonly currencies = currency.options;
  protected readonly fields = columns;
  protected readonly fieldLabels = {
    date: $localize`:@@personalMovementDate:Date`,
    kind: $localize`:@@personalMovementKind:Movement type`,
    debit: $localize`:@@importDebitColumn:Debit column`,
    credit: $localize`:@@importCreditColumn:Credit column`,
    amount: $localize`:@@personalMovementAmount:Amount`,
    currency: $localize`:@@personalAccountCurrency:Currency`,
    note: $localize`:@@personalMovementNote:Note`,
    reference: $localize`:@@onboardingReference:Reference`,
  };

  readonly standalone = input(false);
  readonly expanded = model(false);
  readonly request = input<string>();
  readonly applied = output<{ before: Ledger; after: Ledger }>();

  readonly busy = signal(false);
  readonly savingRfc = signal(false);

  protected readonly savedRfc = () => this.store.ledger()?.ownerRfc ?? '';

  readonly reviewVisible = computed(() =>
    Boolean(this.proposal() && !this.filePicker() && (!this.invoiceSelected() || this.savedRfc())),
  );

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.invoice.set(null);
      this.queuedFile = undefined;
    });
  }

  protected toggle(open: boolean): void {
    this.expanded.set(open);
  }

  protected async select(event: Event): Promise<void> {
    const picker = event.target as HTMLInputElement;
    const file = picker.files?.[0];

    if (!event.isTrusted || !file || (this.busy() && !this.savingRfc())) {
      return;
    }

    picker.value = '';
    this.clear();
    this.fileName.set(file.name);

    if (this.savingRfc()) {
      this.queuedFile = file;

      return;
    }

    await this.readSelection(file);
  }

  protected readCsv(value: string): void {
    const text = this.csvText();

    if (text === null) {
      return;
    }

    this.tables.set(null);
    this.ambiguousDelimiter.set(false);
    this.error.set(null);

    try {
      this.tables.set([readImportCsv(text, csvDelimiter.safeParse(value).data)]);
    } catch (error) {
      if (error instanceof Error && error.message === 'file_delimiter_ambiguous') {
        this.ambiguousDelimiter.set(true);
      } else {
        this.error.set(readImportError(error).message);
      }
    }
  }

  protected async map(event: Event, form: HTMLFormElement): Promise<void> {
    event.preventDefault();
    const table = this.tables()?.[this.sheet()];
    const digest = this.fileDigest;

    if (!table || !digest || !event.isTrusted || this.busy()) {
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
    const mapping = {
      ...indices,
      ...(fixed && { currency: undefined, fixedCurrency: fixed }),
      dateFormat: data.get('dateFormat'),
      decimal: data.get('decimal'),
      thousands: importThousands.safeParse(data.get('thousands')).data,
    };

    this.busy.set(true);

    try {
      await this.prepare(mapImportTable(table, fileColumnMapping.parse(mapping)), digest);
    } catch (error) {
      this.error.set(mapImportError(error));
    } finally {
      this.busy.set(false);
    }
  }

  protected clear(): void {
    this.filePicker.set(false);
    this.proposal.set(null);
    this.invoice.set(null);
    this.queuedFile = undefined;
    this.rfcStatus.set(null);
    this.csvText.set(null);
    this.ambiguousDelimiter.set(false);
    this.sheet.set(0);
    this.skipped.set(false);
    this.tables.set(null);
    this.fileDigest = null;
    this.error.set(null);
    this.saved.set(false);
    this.duplicate.set(false);
  }

  protected async saveRfc(event: Event, form: HTMLFormElement): Promise<void> {
    event.preventDefault();

    const invoice = this.invoice();

    if (!event.isTrusted || !invoice || this.busy() || !this.ready()) {
      return;
    }

    const raw = String(new FormData(form).get('rfc') ?? '').trim();
    const parsed = ownerRfc.safeParse(raw);

    if (raw && !parsed.success) {
      this.rfcStatus.set('invalid');

      return;
    }

    this.busy.set(true);
    this.savingRfc.set(true);
    this.rfcStatus.set(null);
    const feedback = this.saveFeedback(() => this.invoice() === invoice);

    try {
      await this.store.update(
        (ledger) => ({ ...ledger, ownerRfc: parsed.data }),
        () => !this.destroyRef.destroyed,
        undefined,
        feedback.beforeWrite,
      );

      if (this.invoice() === invoice) {
        await this.refreshInvoice(invoice);
      }
    } catch {
      feedback.reportFailure(() => this.rfcStatus.set('error'));
    } finally {
      this.savingRfc.set(false);
      this.busy.set(false);

      const queued = this.queuedFile;

      this.queuedFile = undefined;

      if (queued && !this.destroyRef.destroyed) {
        await this.readSelection(queued);
      }
    }
  }

  protected async save({ plan, accountIds, balanceDate }: ApprovedImport): Promise<void> {
    const active = this.proposal();

    if (!active || this.busy()) {
      return;
    }

    this.busy.set(true);
    this.error.set(null);
    const feedback = this.saveFeedback(() => this.proposal() === active);

    try {
      const { before, revision } = active;
      const reconciliationDigest = await importReconciliationPlanDigest(plan);
      const planDigest = await sha256(
        canonicalFinanceInput({ revision, accountIds, reconciliationDigest, ...(balanceDate && { balanceDate }) }),
      );
      const after = await applyImportReconciliation(before, plan, accountIds, planDigest, balanceDate);

      if (before === after) {
        this.clear();
        this.duplicate.set(true);

        return;
      }

      await this.store.update(
        (ledger) => {
          // An unsynced draft can change while the server revision stays the same.
          if (ledger !== before || (balanceDate && balanceDate !== localCalendarDate())) {
            throw new VaultError('revision-conflict');
          }

          return after;
        },
        () => !this.destroyRef.destroyed && this.proposal() === active && active.current(),
        revision,
        feedback.beforeWrite,
      );

      this.clear();
      this.saved.set(true);
      this.applied.emit({ before, after });
    } catch (error) {
      feedback.reportFailure(() => {
        if (error instanceof VaultError && error.code === 'revision-conflict' && active.current()) {
          const { batch, rowOptions } = active;

          if (batch.groups[0].rows.some(({ source }) => source.format === 'cfdi')) {
            this.clear();
            this.error.set(readCfdiAgain);
          } else {
            this.setProposal({ ...batch, groups: batch.groups.map((group) => ({ ...group })) }, rowOptions);
            this.error.set(reviewChanged);
          }
        } else if (error instanceof LedgerMovementLimit) {
          this.error.set(importCapacityMessage(active.before));
        } else if (error instanceof LedgerStorageLimit) {
          this.error.set(ledgerChangeError(error));
        } else {
          this.error.set(saveImportError(error));
        }
      });
    } finally {
      this.busy.set(false);
    }
  }

  private async refreshInvoice(invoice: File): Promise<void> {
    this.proposal.set(null);
    this.error.set(null);
    this.duplicate.set(false);
    this.rfcStatus.set('saved');

    try {
      await this.readFile(invoice, 'cfdi');
    } catch (error) {
      if (this.invoice() === invoice) {
        this.error.set(readImportError(error).message);
      }
    }
  }

  private async readSelection(file: File): Promise<void> {
    this.busy.set(true);
    this.fileReading.set(true);

    try {
      if (file.size > maxImportFileBytes) {
        throw new Error('size_limit');
      }

      await this.readFile(file, importFileFormat(file.name));
    } catch (error) {
      const { code, message } = readImportError(error);

      this.error.set(message);

      console.error('app.local_import_failed', code);
    } finally {
      this.fileReading.set(false);
      this.busy.set(false);
    }
  }

  private async readFile(file: File, format: ReturnType<typeof importFileFormat>): Promise<void> {
    if (format === 'cfdi') {
      this.invoice.set(file);
    }

    const buffer = await file.arrayBuffer();
    const digest = await sha256(buffer);

    if (this.destroyRef.destroyed || !this.store.ready()) {
      return;
    }

    const decode = () => new TextDecoder('utf-8', { fatal: true }).decode(buffer);

    if (format === 'csv') {
      this.fileDigest = digest;
      this.csvText.set(decode());
      this.readCsv('');

      return;
    }

    if (format === 'xlsx') {
      const tables = await readImportWorkbook(buffer);

      if (!tables.length) {
        throw new Error('file_table_invalid');
      }

      this.fileDigest = digest;
      this.tables.set(tables);

      return;
    }

    if (this.invoice() !== file) {
      return;
    }

    const rfc = this.savedRfc();
    const { rows, skipped } = readImportCfdi(decode(), parseCfdiXml, rfc);

    this.skipped.set(Boolean(skipped));

    if (rows.length) {
      await this.prepare(rows, digest, { file, rfc });
    }
  }

  private async prepare(rows: ImportRow[], fileDigest: string, invoice?: { file: File; rfc: string }): Promise<void> {
    const batch = importInput.parse({
      requestId: this.request() ?? crypto.randomUUID(),
      groups: [{ account: null, rows, budgets: [] }],
    });
    const digest = await importDigest(batch);

    if (this.destroyRef.destroyed || !this.store.ready()) {
      return;
    }

    if (invoice && this.invoice() !== invoice.file) {
      return;
    }

    if (invoice && invoice.rfc !== this.savedRfc()) {
      this.error.set(readCfdiAgain);

      return;
    }

    this.tables.set(null);
    this.csvText.set(null);
    this.fileDigest = null;

    if (this.store.ledger()?.imports.some((entry) => entry.digest === digest && !entry.rowOutcomes)) {
      this.duplicate.set(true);

      return;
    }

    const rowOptions = batch.groups[0].rows.map(
      ({ source: { row, sheet, page } }, index): ImportReconciliationRowOptions => ({
        position: { group: 1, row: index + 1 },
        file: { kind: 'file', digest: fileDigest, position: { row: row ?? index + 1, sheet, page } },
        movementId: crypto.randomUUID(),
      }),
    );

    this.setProposal(batch, rowOptions);
  }

  private setProposal(batch: ImportBatch, rowOptions: ImportReconciliationRowOptions[]): void {
    const before = this.store.ledger();
    const revision = this.store.revision();

    if (!before || revision === undefined || this.destroyRef.destroyed) {
      return;
    }

    this.proposal.set({ batch, rowOptions, before, revision, current: this.store.guardReady() });
  }
}
