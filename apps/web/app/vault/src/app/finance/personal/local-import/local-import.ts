import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, inject, input, model, output, signal } from '@angular/core';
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
  sha256,
  type ImportBatch,
  type ImportReconciliationRowOptions,
  type ImportRow,
  type Ledger,
} from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';
import { Button, Loader, Disclosure, Field, Input, Select, Text } from '@nive/web-angular/ui';

import { ImportReview, type ApprovedImport } from '../import-review/import-review';
import { importCapacityMessage } from '../ledger-changes';
import { LedgerStore } from '../ledger-store';

const columns = ['date', 'kind', 'amount', 'debit', 'credit', 'currency', 'note', 'reference'] as const;
const fileImportError = $localize`:@@importLocalError:Check the format and the 50-row limit. Unlock your vault before trying again.`;
const reviewChanged = $localize`:@@importReviewChanged:Your data changed. Review the rows again before saving.`;
const readCfdiAgain = $localize`:@@importRereadCfdi:Your data changed. Select the XML file again to review it with your current RFC.`;
const parseCfdiXml = (text: string) => new DOMParser().parseFromString(text, 'application/xml');
const fileReadErrorCodes = new Set([
  'size_limit',
  'file_format_invalid',
  'file_table_invalid',
  'file_delimiter_ambiguous',
  'file_xml_invalid',
  'file_cfdi_invalid',
  'file_rows_limit',
]);

type Proposal = {
  batch: ImportBatch;
  rowOptions: ImportReconciliationRowOptions[];
  before: Ledger;
  revision: number;
  current: () => boolean;
};

@Component({
  selector: 'app-local-import',
  imports: [Loader, Button, Disclosure, Field, Input, Select, Text, ImportReview, NgTemplateOutlet],
  template: `
    @if (request()) {
      <ng-container *ngTemplateOutlet="importer" />
    } @else {
      <details appUI #details [open]="expanded()" (toggle)="toggle(details.open)">
        <summary i18n="@@importLocal">Import a file on this device</summary>

        <ng-container *ngTemplateOutlet="importer" />
      </details>
    }

    <ng-template #importer>
      <div class="grid gap-3">
        <p appUI tone="muted" i18n="@@importLocalHelp">
          Review up to 50 rows before saving. The file is processed on this device.
        </p>

        @if (ready() && !proposal() && !tables()) {
          <form #profile (submit)="saveRfc($event, profile)" class="grid gap-2 sm:max-w-sm">
            <app-field
              control-id="personal-import-rfc"
              label="Your RFC"
              i18n-label="@@importOwnerRfc"
              description="Save your RFC to identify invoices you issued or received."
              i18n-description="@@importOwnerRfcHelp"
              #rfcField="appField"
            >
              <input
                appUI
                id="personal-import-rfc"
                name="rfc"
                [value]="savedRfc()"
                maxlength="13"
                autocomplete="off"
                spellcheck="false"
                [attr.aria-describedby]="rfcField.describedBy()"
                [disabled]="busy()"
              />
            </app-field>

            <button appUI type="submit" [disabled]="busy()" i18n="@@importSaveRfc">Save RFC</button>

            @if (rfcStatus() === 'saved') {
              <p role="status" i18n="@@importRfcSaved">Your RFC setting was saved.</p>
            } @else if (rfcStatus() === 'invalid') {
              <p role="alert" i18n="@@importRfcInvalid">Check that your RFC has 12 or 13 characters.</p>
            } @else if (rfcStatus() === 'error') {
              <p role="alert" i18n="@@importRfcError">We couldn’t save your RFC. Try again.</p>
            }
          </form>
        }

        @if (proposal(); as value) {
          <app-import-review
            [batch]="value.batch"
            [options]="value.rowOptions"
            [before]="value.before"
            [busy]="saving()"
            (approved)="save($event)"
            (rejected)="clear()"
          />
        } @else {
          <app-field
            control-id="personal-import-file"
            label="Local file"
            i18n-label="@@personalImportFileLabel"
            description="Bank statement (CSV or XLSX) or invoice (XML)"
            i18n-description="@@personalImportFileHelp"
            #fileField="appField"
          >
            <input
              id="personal-import-file"
              type="file"
              accept=".csv,.xlsx,.xml"
              class="max-w-full ui-focus-ring"
              [disabled]="busy()"
              [attr.aria-describedby]="fileField.describedBy()"
              (change)="select($event)"
            />
          </app-field>

          <div role="status" class="flex items-center gap-2 text-sm empty:hidden">
            @if (fileReading()) {
              <span appUI="loader" aria-hidden="true"></span>

              <span i18n="@@importReadingFile">Reading your file…</span>
            }
          </div>

          @if (csvText() !== null) {
            <label>
              <span i18n="@@importCsvDelimiter">CSV separator</span>

              <select appUI #separator [disabled]="busy()" (change)="readCsv(separator.value)">
                <option value="" i18n="@@importDelimiterAuto">Detect automatically</option>

                <option value="," i18n="@@importDelimiterComma">Comma</option>

                <option value=";" i18n="@@importDelimiterSemicolon">Semicolon</option>

                <option [value]="'	'" i18n="@@importDelimiterTab">Tab</option>
              </select>
            </label>

            @if (ambiguousDelimiter()) {
              <p role="alert" i18n="@@importDelimiterAmbiguous">Choose the separator your CSV uses.</p>
            }
          }

          @if (tables(); as available) {
            @if (available.length > 1) {
              <label>
                <span i18n="@@importSheet">Worksheet</span>

                <select appUI #worksheet (change)="sheet.set(worksheet.selectedIndex)">
                  @for (table of available; track table.sheet) {
                    <option>{{ table.sheet }}</option>
                  }
                </select>
              </label>
            }

            @let table = available[sheet()];
            @if (table) {
              <form #form class="grid gap-2 sm:grid-cols-3" (submit)="reviewRows.track(map($event, form))">
                @for (field of fields; track field) {
                  <label
                    >{{ fieldLabels[field]
                    }}<select appUI [name]="field">
                      <option value="-1" i18n="@@importUnmapped">Unmapped</option>

                      @for (column of table.headers; track $index) {
                        <option [value]="$index" [selected]="column.trim().toLowerCase() === field">
                          {{ column }} ({{ $index + 1 }})
                        </option>
                      }
                    </select></label
                  >
                }

                <label>
                  <span i18n="@@importDateFormat">Date format</span>

                  <select appUI name="dateFormat">
                    @for (format of dateFormats; track format) {
                      <option>{{ format }}</option>
                    }
                  </select>
                </label>

                <label>
                  <span i18n="@@importFixedCurrency">Currency for all rows</span>

                  <select appUI name="fixedCurrency">
                    <option value="" i18n="@@importCurrencyColumn">Use mapped column</option>

                    @for (code of currencies; track code) {
                      <option>{{ code }}</option>
                    }
                  </select>
                </label>

                <label>
                  <span i18n="@@importDecimal">Decimal separator</span>

                  <select appUI name="decimal">
                    <option value=".">.</option>

                    <option value=",">,</option>
                  </select>
                </label>

                <label>
                  <span i18n="@@importThousands">Thousands separator</span>

                  <select appUI name="thousands">
                    <option value="" i18n="@@importNoThousands">None</option>

                    <option value=",">,</option>

                    <option value=".">.</option>

                    <option value=" " i18n="@@importSpaceThousands">Space</option>
                  </select>
                </label>

                <button appUI #reviewRows="appButton" uiBusyDelay="300" type="submit" i18n="@@importMap">
                  Review assigned rows
                </button>
              </form>
            }
          }
        }

        @if (error(); as message) {
          <p role="alert">{{ message }}</p>
        }

        @if (skipped()) {
          <p role="status" i18n="@@importSkippedTransferInvoice">This transfer invoice has no movement to add.</p>
        }

        @if (duplicate()) {
          <p role="status" i18n="@@importAlreadyApplied">These transactions are already in your data.</p>
        }

        @if (saved()) {
          <p role="status" i18n="@@personalSaved">Saved in your personal vault.</p>
        }
      </div>
    </ng-template>
  `,
})
export class LocalImport {
  private readonly store = inject(LedgerStore);
  private readonly destroyRef = inject(DestroyRef);

  private fileDigest: string | null = null;

  protected readonly csvText = signal<string | null>(null);
  protected readonly ambiguousDelimiter = signal(false);
  protected readonly tables = signal<ImportTable[] | null>(null);
  protected readonly sheet = signal(0);
  protected readonly skipped = signal(false);
  protected readonly rfcStatus = signal<'saved' | 'invalid' | 'error' | null>(null);
  protected readonly proposal = signal<Proposal | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly duplicate = signal(false);
  protected readonly saved = signal(false);
  protected readonly saving = signal(false);
  protected readonly fileReading = signal(false);

  protected readonly dateFormats = importDateFormat.options;
  protected readonly currencies = currency.options;
  protected readonly ready = this.store.ready;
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

  readonly expanded = model(false);
  readonly request = input<string>();
  readonly applied = output<{ before: Ledger; after: Ledger }>();

  readonly busy = signal(false);

  protected readonly savedRfc = () => this.store.ledger()?.ownerRfc ?? '';

  protected toggle(open: boolean): void {
    this.expanded.set(open);
  }

  protected async select(event: Event): Promise<void> {
    const picker = event.target as HTMLInputElement;
    const file = picker.files?.[0];

    if (!event.isTrusted || !file || this.busy()) {
      return;
    }

    picker.value = '';
    this.clear();
    this.busy.set(true);
    this.fileReading.set(true);

    try {
      await this.readFile(file);
    } catch (error) {
      this.error.set(fileImportError);
      const code = error instanceof Error && fileReadErrorCodes.has(error.message) ? error.message : 'unexpected';

      console.error('app.local_import_failed', code);
    } finally {
      this.fileReading.set(false);
      this.busy.set(false);
    }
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
        this.error.set(fileImportError);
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
    } catch {
      this.error.set(fileImportError);
    } finally {
      this.busy.set(false);
    }
  }

  protected clear(): void {
    this.proposal.set(null);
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

    if (!event.isTrusted || this.busy() || !this.ready()) {
      return;
    }

    const raw = String(new FormData(form).get('rfc') ?? '').trim();
    const parsed = ownerRfc.safeParse(raw);

    if (raw && !parsed.success) {
      this.rfcStatus.set('invalid');

      return;
    }

    this.busy.set(true);
    this.rfcStatus.set(null);

    try {
      await this.store.update(
        (ledger) => ({ ...ledger, ownerRfc: parsed.data }),
        () => !this.destroyRef.destroyed,
      );

      this.rfcStatus.set('saved');
    } catch {
      this.rfcStatus.set('error');
    } finally {
      this.busy.set(false);
    }
  }

  protected async save({ plan, accountIds }: ApprovedImport): Promise<void> {
    const active = this.proposal();

    if (!active || this.busy()) {
      return;
    }

    this.busy.set(true);
    this.saving.set(true);
    this.error.set(null);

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
      );

      this.clear();
      this.saved.set(true);
      this.applied.emit({ before, after });
    } catch (error) {
      if (error instanceof VaultError && error.code === 'revision-conflict' && active.current()) {
        const { batch, rowOptions } = active;

        if (batch.groups[0].rows.some(({ source }) => source.format === 'cfdi')) {
          this.clear();
          this.error.set(readCfdiAgain);
        } else {
          this.setProposal({ ...batch, groups: batch.groups.map((group) => ({ ...group })) }, rowOptions);
          this.error.set(reviewChanged);
        }
      } else {
        this.error.set(error instanceof LedgerMovementLimit ? importCapacityMessage(active.before) : fileImportError);
      }
    } finally {
      this.saving.set(false);
      this.busy.set(false);
    }
  }

  private async readFile(file: File): Promise<void> {
    if (file.size > maxImportFileBytes) {
      throw new Error('size_limit');
    }

    const buffer = await file.arrayBuffer();
    const digest = await sha256(buffer);

    if (this.destroyRef.destroyed || !this.store.ready()) {
      return;
    }

    const format = importFileFormat(file.name);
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

    const rfc = this.savedRfc();
    const { rows, skipped } = readImportCfdi(decode(), parseCfdiXml, rfc);

    this.skipped.set(Boolean(skipped));

    if (rows.length) {
      await this.prepare(rows, digest, rfc);
    }
  }

  private async prepare(rows: ImportRow[], fileDigest: string, parsedRfc?: string): Promise<void> {
    const batch = importInput.parse({
      requestId: this.request() ?? crypto.randomUUID(),
      groups: [{ account: null, rows, budgets: [] }],
    });
    const digest = await importDigest(batch);

    if (this.destroyRef.destroyed || !this.store.ready()) {
      return;
    }

    if (parsedRfc !== undefined && parsedRfc !== this.savedRfc()) {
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
