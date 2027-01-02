import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, computed, inject, input, model, output, signal } from '@angular/core';
import {
  applyImportReconciliation,
  canonicalFinanceInput,
  importInput,
  importReconciliationPlanDigest,
  sha256,
  type ImportRow,
  importFileFormat,
  maxImportFileBytes,
  ownerRfc,
  readImportCfdi,
  importDigest,
  LedgerMovementLimit,
  LedgerStorageLimit,
  localCalendarDate,
  type ImportBatch,
  type ImportReconciliationRowOptions,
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
import { LocalStatement } from './local-statement';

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

  private selection?: readonly File[];
  private queuedFiles?: readonly File[];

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

  protected readonly statement = new LocalStatement();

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

  protected async map(event: Event, form: HTMLFormElement): Promise<void> {
    event.preventDefault();

    if (!event.isTrusted || this.busy()) {
      return;
    }

    this.busy.set(true);

    try {
      const statement = this.statement.map(form);

      if (statement) {
        await this.prepare([statement]);
      }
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
    this.statement.clear();
    this.skipped.set(false);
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
        balanceDate ? { plan, accountIds, balanceDate } : undefined,
      );

      this.clear();
      this.saved.set(true);
      this.applied.emit({ before, after });
    } catch (error) {
      feedback.reportFailure(() => {
        if (error instanceof VaultError && error.code === 'revision-conflict' && active.current()) {
          this.handleRevisionConflict(active);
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

  private handleRevisionConflict(active: Proposal): void {
    const { batch, rowOptions, invoiceFiles } = active;
    const invoices = this.invoices();

    if (invoices && (active.before.ownerRfc ?? '') !== this.savedRfc()) {
      this.askToReselectInvoices(invoices);

      return;
    }

    this.setProposal(batch, rowOptions, invoiceFiles);
    this.error.set(reviewChanged);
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

          return;
        }

        const error = await this.statement.read(file, format, () => this.isCurrent(files));

        if (error && this.isCurrent(files)) {
          this.error.set(error);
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

    this.statement.clear();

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
    invoiceFiles: readonly string[],
  ): void {
    const before = this.store.ledger();
    const revision = this.store.revision();

    if (!before || revision === undefined || this.destroyRef.destroyed) {
      return;
    }

    this.proposal.set({ batch, rowOptions, invoiceFiles, before, revision, current: this.store.guardReady() });
  }
}
