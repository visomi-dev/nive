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
  sha256,
  type ImportBatch,
  type ImportReconciliationRowOptions,
  type ImportRow,
  type Ledger,
} from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';
import { Alert, Button, Loader, Disclosure, Field, Input, Select, Text } from '@nive/web-angular/ui';
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';

import { injectFinanceSaveFeedback } from '../../finance-save-notice';
import { ImportReview, type ApprovedImport } from '../import-review/import-review';
import { importCapacityMessage, ledgerChangeError } from '../ledger-changes';
import { LedgerStore } from '../ledger-store';

import { ImportFileNotices } from './import-file-notices/import-file-notices';
import { mapImportError, readImportError, saveImportError } from './local-import-errors';
import {
  checkInvoiceSelection,
  maxInvoiceGroups,
  parseCfdiXml,
  readInvoiceSelection,
  type InvoiceNotice,
} from './local-invoices';

const columns = ['date', 'kind', 'amount', 'debit', 'credit', 'currency', 'note', 'reference'] as const;
const reviewChanged = $localize`:@@importReviewChanged:Your data changed. Review the rows again before saving.`;
const readCfdiAgain = $localize`:@@importRereadCfdi:Your data changed. Select the XML file again to review it with your current RFC.`;
const readInvoicesAgain = $localize`:@@importRereadInvoices:Your data changed. Select the invoices again to review them with your current RFC.`;

type Proposal = {
  batch: ImportBatch;
  rowOptions: ImportReconciliationRowOptions[];
  invoiceFiles: readonly string[];
  before: Ledger;
  revision: number;
  current: () => boolean;
};

@Component({
  selector: 'app-local-import',
  imports: [
    Alert,
    ActionRow,
    Loader,
    Button,
    Disclosure,
    Field,
    Input,
    Select,
    Text,
    ImportReview,
    ImportFileNotices,
    NgTemplateOutlet,
  ],
  templateUrl: './local-import.html',
})
export class LocalImport {
  private readonly store = inject(LedgerStore);
  private readonly destroyRef = inject(DestroyRef);

  private readonly invoices = signal<readonly File[] | null>(null);

  protected readonly ready = this.store.ready;

  private readonly saveFeedback = injectFinanceSaveFeedback('personal', () => this.ready());

  private fileDigest: string | null = null;
  private selection?: readonly File[];
  private queuedFiles?: readonly File[];

  protected readonly csvText = signal<string | null>(null);
  protected readonly ambiguousDelimiter = signal(false);
  protected readonly tables = signal<ImportTable[] | null>(null);
  protected readonly sheet = signal(0);
  protected readonly skipped = signal(false);
  protected readonly rfcStatus = signal<'saved' | 'invalid' | 'error' | null>(null);
  protected readonly proposal = signal<Proposal | null>(null);
  protected readonly filePicker = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly mixedSelection = signal(false);
  protected readonly duplicate = signal(false);
  protected readonly saved = signal(false);
  protected readonly fileReading = signal(false);
  protected readonly fileName = signal('');
  protected readonly invoiceNotices = signal<InvoiceNotice[]>([]);

  protected readonly invoiceSelected = computed(() => this.invoices() !== null);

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
    Boolean(this.proposal() && !this.filePicker() && !this.savingRfc() && (!this.invoiceSelected() || this.savedRfc())),
  );

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.selection = undefined;
      this.invoices.set(null);
      this.queuedFiles = undefined;
    });
  }

  protected toggle(open: boolean): void {
    this.expanded.set(open);
  }

  protected async select(event: Event): Promise<void> {
    const picker = event.target as HTMLInputElement;

    if (!event.isTrusted || !picker.files?.length || (this.busy() && !this.savingRfc())) {
      return;
    }

    const files = [...picker.files];

    picker.value = '';
    this.clear();
    this.selection = files;
    this.fileName.set(files.length === 1 ? files[0].name : '');

    if (this.savingRfc()) {
      this.queuedFiles = files;

      return;
    }

    await this.readSelection(files);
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
      await this.prepare([{ rows: mapImportTable(table, fileColumnMapping.parse(mapping)), digest }]);
    } catch (error) {
      this.error.set(mapImportError(error));
    } finally {
      this.busy.set(false);
    }
  }

  protected clear(): void {
    this.filePicker.set(false);
    this.proposal.set(null);
    this.invoices.set(null);
    this.selection = undefined;
    this.queuedFiles = undefined;
    this.invoiceNotices.set([]);
    this.rfcStatus.set(null);
    this.csvText.set(null);
    this.ambiguousDelimiter.set(false);
    this.sheet.set(0);
    this.skipped.set(false);
    this.tables.set(null);
    this.fileDigest = null;
    this.error.set(null);
    this.mixedSelection.set(false);
    this.saved.set(false);
    this.duplicate.set(false);
  }

  protected async saveRfc(event: Event, form: HTMLFormElement): Promise<void> {
    event.preventDefault();

    const invoices = this.invoices();

    if (!event.isTrusted || !invoices || this.busy() || !this.ready()) {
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
    const feedback = this.saveFeedback(() => this.invoices() === invoices);

    try {
      await this.store.update(
        (ledger) => ({ ...ledger, ownerRfc: parsed.data }),
        () => !this.destroyRef.destroyed,
        undefined,
        feedback.beforeWrite,
      );

      if (this.invoices() === invoices) {
        await this.refreshInvoices(invoices);
      }
    } catch {
      feedback.reportFailure(() => this.rfcStatus.set('error'));
    } finally {
      this.savingRfc.set(false);
      this.busy.set(false);

      const queued = this.queuedFiles;

      this.queuedFiles = undefined;

      if (queued && !this.destroyRef.destroyed) {
        await this.readSelection(queued);
      }
    }
  }

  protected async save({ plan, accountIds }: ApprovedImport): Promise<void> {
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
      const planDigest = await sha256(canonicalFinanceInput({ revision, accountIds, reconciliationDigest }));
      const after = await applyImportReconciliation(before, plan, accountIds, planDigest);

      if (before === after) {
        this.clear();
        this.duplicate.set(true);

        return;
      }

      await this.store.update(
        (ledger) => {
          // An unsynced draft can change while the server revision stays the same.
          if (ledger !== before) {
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

          const invoices = this.invoices();

          if (invoices) {
            this.askToReselectInvoices(invoices);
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

  private async refreshInvoices(files: readonly File[]): Promise<void> {
    this.proposal.set(null);
    this.error.set(null);
    this.duplicate.set(false);
    this.rfcStatus.set('saved');

    try {
      await this.readInvoices(files);
    } catch (error) {
      if (this.isCurrent(files)) {
        this.error.set(readImportError(error).message);
      }
    }
  }

  private isCurrent(files: readonly File[]): boolean {
    return this.selection === files && !this.destroyRef.destroyed && this.ready();
  }

  private askToReselectInvoices(files: readonly File[]): void {
    this.clear();
    this.error.set(files.length === 1 ? readCfdiAgain : readInvoicesAgain);
  }

  private async readSelection(files: readonly File[]): Promise<void> {
    this.busy.set(true);
    this.fileReading.set(true);

    try {
      if (files.length > 1) {
        checkInvoiceSelection(files);

        await this.readInvoices(files);
      } else {
        const [file] = files;

        if (file.size > maxImportFileBytes) {
          throw new Error('size_limit');
        }

        const format = importFileFormat(file.name);

        if (format === 'cfdi') {
          this.invoices.set(files);

          await this.readInvoices(files);
        } else {
          await this.readStatement(files, format);
        }
      }
    } catch (error) {
      const { code, message } = readImportError(error);

      if (this.isCurrent(files)) {
        this.mixedSelection.set(code === 'file_mixed_selection');
        this.error.set(message);

        if (files.length === 1) {
          console.error('app.local_import_failed', code);
        }
      }
    } finally {
      this.fileReading.set(false);
      this.busy.set(false);
    }
  }

  private async readStatement(files: readonly File[], format: 'csv' | 'xlsx'): Promise<void> {
    const buffer = await files[0].arrayBuffer();
    const digest = await sha256(buffer);

    if (!this.isCurrent(files)) {
      return;
    }

    if (format === 'csv') {
      this.fileDigest = digest;
      this.csvText.set(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
      this.readCsv('');

      return;
    }

    const tables = await readImportWorkbook(buffer);

    if (!tables.length) {
      throw new Error('file_table_invalid');
    }

    if (!this.isCurrent(files)) {
      return;
    }

    this.fileDigest = digest;
    this.tables.set(tables);
  }

  private async readInvoices(files: readonly File[]): Promise<void> {
    const rfc = this.savedRfc();

    if (files.length === 1) {
      const buffer = await files[0].arrayBuffer();
      const digest = await sha256(buffer);

      if (!this.isCurrent(files)) {
        return;
      }

      const { rows, skipped } = readImportCfdi(
        new TextDecoder('utf-8', { fatal: true }).decode(buffer),
        parseCfdiXml,
        rfc,
      );

      this.skipped.set(Boolean(skipped));

      if (rows.length) {
        await this.prepare([{ rows, digest }], { files, rfc });
      }

      return;
    }

    const result = await readInvoiceSelection(files, rfc, () => this.isCurrent(files));

    if (!result || !this.isCurrent(files)) {
      return;
    }

    if (rfc !== this.savedRfc()) {
      this.askToReselectInvoices(files);

      return;
    }

    this.invoiceNotices.set(result.notices);
    this.invoices.set(result.groups.length ? files : null);

    if (result.groups.length > maxInvoiceGroups) {
      throw new Error('file_invoice_groups');
    }

    if (!result.groups.length) {
      return;
    }

    await this.prepare(result.groups, { files, rfc });
  }

  private async prepare(
    groups: readonly { rows: ImportRow[]; digest: string; fileName?: string }[],
    invoice?: { files: readonly File[]; rfc: string },
  ): Promise<void> {
    const batch = importInput.parse({
      requestId: this.request() ?? crypto.randomUUID(),
      groups: groups.map(({ rows }) => ({ account: null, rows, budgets: [] })),
    });
    const digest = await importDigest(batch);

    if (this.destroyRef.destroyed || !this.ready() || (invoice && !this.isCurrent(invoice.files))) {
      return;
    }

    if (invoice && invoice.rfc !== this.savedRfc()) {
      this.askToReselectInvoices(invoice.files);

      return;
    }

    this.tables.set(null);
    this.csvText.set(null);
    this.fileDigest = null;

    if (this.store.ledger()?.imports.some((entry) => entry.digest === digest && !entry.rowOutcomes)) {
      this.duplicate.set(true);

      return;
    }

    const rowOptions = batch.groups.flatMap(({ rows }, group) =>
      rows.map(({ source: { row, sheet, page } }, index): ImportReconciliationRowOptions => ({
        position: { group: group + 1, row: index + 1 },
        file: { kind: 'file', digest: groups[group].digest, position: { row: row ?? index + 1, sheet, page } },
        movementId: crypto.randomUUID(),
      })),
    );
    const invoiceFiles = groups.flatMap(({ fileName }) => (fileName === undefined ? [] : [fileName]));

    this.setProposal(batch, rowOptions, invoiceFiles);
  }

  private setProposal(
    batch: ImportBatch,
    rowOptions: ImportReconciliationRowOptions[],
    invoiceFiles: readonly string[] = [],
  ): void {
    const before = this.store.ledger();
    const revision = this.store.revision();

    if (!before || revision === undefined || this.destroyRef.destroyed) {
      return;
    }

    this.proposal.set({ batch, rowOptions, invoiceFiles, before, revision, current: this.store.guardReady() });
  }
}
