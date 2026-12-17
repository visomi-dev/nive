import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, afterNextRender, inject, input, model, output, signal } from '@angular/core';
import {
  applyImportReconciliation,
  canonicalFinanceInput,
  importDigest,
  importInput,
  importReconciliationPlanDigest,
  sha256,
  type ImportBatch,
  type ImportReconciliationRowOptions,
  type ImportRow,
  type Ledger,
} from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';

import { activityFailure, BrowserTelemetry } from '../../../observability/browser-telemetry';
import { Button, Loader, Disclosure, Field, Select, Text } from '../../../ui';
import { ImportReview, type ApprovedImport } from '../import-review/import-review';
import { LedgerStore } from '../ledger-store';

import { columns, mapCsv, readCfdi, readCsv, type Mapping } from './import-files';

type Proposal = {
  batch: ImportBatch;
  rowOptions: ImportReconciliationRowOptions[];
  before: Ledger;
  revision: number;
  current: () => boolean;
};

@Component({
  selector: 'app-local-import',
  imports: [Loader, Button, Disclosure, Field, Select, Text, ImportReview, NgTemplateOutlet],
  template: `
    @if (request()) {
      <ng-container *ngTemplateOutlet="importer" />
    } @else {
      <details appUI #details [open]="expanded()" (toggle)="toggle(details.open)">
        <summary i18n="@@importLocal">Import CSV or CFDI on this device</summary>

        <ng-container *ngTemplateOutlet="importer" />
      </details>
    }

    <ng-template #importer>
      <div class="grid gap-3">
        <p appUI tone="muted" i18n="@@importLocalHelp">
          Review up to 50 rows before saving. The file is processed on this device.
        </p>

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
            description="CSV or CFDI 4.0 XML"
            i18n-description="@@personalImportFileHelp"
            #fileField="appField"
          >
            <input
              id="personal-import-file"
              type="file"
              accept=".csv,.xml"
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

          @if (records(); as table) {
            <form #form class="grid gap-2 sm:grid-cols-3" (submit)="reviewRows.track(map($event, form))">
              @for (field of fields; track field) {
                <label
                  >{{ fieldLabels[field]
                  }}<select appUI [name]="field">
                    <option value="-1" i18n="@@importUnmapped">Unmapped</option>

                    @for (column of table[0]; track $index) {
                      <option [value]="$index" [selected]="column.trim().toLowerCase() === field">
                        {{ column }} ({{ $index + 1 }})
                      </option>
                    }
                  </select></label
                >
              }

              <button appUI #reviewRows="appButton" uiBusyDelay="300" type="submit" i18n="@@importMap">
                Review assigned rows
              </button>
            </form>
          }
        }

        @if (error()) {
          <p role="alert" i18n="@@importLocalError">Check the file format, the 50-row limit and your open vault.</p>
        }

        @if (stale()) {
          <p role="alert" i18n="@@importReviewChanged">The vault changed. Review the rows again before saving.</p>
        }

        @if (duplicate()) {
          <p role="status" i18n="@@importAlreadyApplied">This batch is already in the vault.</p>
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
  private readonly telemetry = inject(BrowserTelemetry, { optional: true });

  private fileDigest: string | null = null;

  protected readonly records = signal<string[][] | null>(null);
  protected readonly proposal = signal<Proposal | null>(null);
  protected readonly error = signal(false);
  protected readonly duplicate = signal(false);
  protected readonly stale = signal(false);
  protected readonly saved = signal(false);
  protected readonly saving = signal(false);
  protected readonly fileReading = signal(false);

  protected readonly fields = columns;
  protected readonly fieldLabels = {
    date: $localize`:@@personalMovementDate:Date`,
    kind: $localize`:@@personalMovementKind:Movement type`,
    amount: $localize`:@@personalMovementAmount:Amount`,
    currency: $localize`:@@personalAccountCurrency:Currency`,
    note: $localize`:@@personalMovementNote:Note`,
    reference: $localize`:@@onboardingReference:Reference`,
  };

  readonly expanded = model(false);
  readonly request = input<string>();
  readonly applied = output<{ before: Ledger; after: Ledger }>();

  readonly busy = signal(false);

  protected toggle(open: boolean): void {
    if (open && !this.expanded()) {
      this.telemetry?.featureOpened('import');
    }

    this.expanded.set(open);
  }

  protected async select(event: Event): Promise<void> {
    const picker = event.target as HTMLInputElement;
    const file = picker.files?.[0];

    if (!event.isTrusted || !file || this.busy()) {
      return;
    }

    const timing = this.telemetry?.productPhase('import', 'read_file');

    picker.value = '';
    this.clear();
    this.busy.set(true);
    this.fileReading.set(true);

    try {
      const read = await this.readFile(file);

      timing?.(read ? 'success' : 'cancelled');
    } catch (error) {
      timing?.(activityFailure(error));
      this.error.set(true);
    } finally {
      this.fileReading.set(false);
      this.busy.set(false);
    }
  }

  protected async map(event: Event, form: HTMLFormElement): Promise<void> {
    event.preventDefault();
    const records = this.records();
    const digest = this.fileDigest;

    if (!records || !digest || !event.isTrusted || this.busy()) {
      return;
    }

    const timing = this.telemetry?.productPhase('import', 'review_rows');
    const data = new FormData(form);
    const mapping = Object.fromEntries(columns.map((field) => [field, Number(data.get(field))])) as Mapping;

    this.busy.set(true);

    try {
      await this.prepare(mapCsv(records, mapping), digest);

      timing?.(this.proposal() || this.duplicate() ? 'success' : 'cancelled');
    } catch (error) {
      timing?.(activityFailure(error));
      this.error.set(true);
    } finally {
      this.busy.set(false);
    }
  }

  protected clear(): void {
    this.proposal.set(null);
    this.records.set(null);
    this.fileDigest = null;
    this.error.set(false);
    this.saved.set(false);
    this.duplicate.set(false);
    this.stale.set(false);
  }

  protected async save({ plan, accountIds }: ApprovedImport): Promise<void> {
    const active = this.proposal();

    if (!active || this.busy()) {
      return;
    }

    const timing = this.telemetry?.productPhase('import', 'save');

    this.busy.set(true);
    this.saving.set(true);
    this.error.set(false);
    this.stale.set(false);

    try {
      const { before, revision } = active;
      const reconciliationDigest = await importReconciliationPlanDigest(plan);
      const planDigest = await sha256(canonicalFinanceInput({ revision, accountIds, reconciliationDigest }));
      const after = await applyImportReconciliation(before, plan, accountIds, planDigest);

      if (before === after) {
        timing?.('cancelled');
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
      timing?.('success', true);
      this.applied.emit({ before, after });
    } catch (error) {
      timing?.(activityFailure(error));

      if (error instanceof VaultError && error.code === 'revision-conflict' && active.current()) {
        const { batch, rowOptions } = active;
        const refreshed = { ...batch, groups: batch.groups.map((group) => ({ ...group })) };

        this.setProposal(refreshed, rowOptions);
        this.stale.set(true);
      } else {
        this.error.set(true);
      }
    } finally {
      this.saving.set(false);
      this.busy.set(false);
    }
  }

  private async readFile(file: File): Promise<boolean> {
    if (file.size > 256 * 1024) {
      throw new Error('size_limit');
    }

    const buffer = await file.arrayBuffer();
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    const digest = await sha256(buffer);

    if (this.destroyRef.destroyed || !this.store.ready()) {
      return false;
    }

    if (file.name.toLowerCase().endsWith('.csv')) {
      this.fileDigest = digest;
      this.records.set(readCsv(text));

      return true;
    }

    await this.prepare([readCfdi(text)], digest);

    return this.proposal() !== null || this.duplicate();
  }

  private async prepare(rows: ImportRow[], fileDigest: string): Promise<void> {
    const batch = importInput.parse({
      requestId: this.request() ?? crypto.randomUUID(),
      groups: [{ account: null, rows, budgets: [] }],
    });
    const digest = await importDigest(batch);

    if (this.destroyRef.destroyed || !this.store.ready()) {
      return;
    }

    this.records.set(null);
    this.fileDigest = null;
    const duplicate =
      this.store.ledger()?.imports.some((entry) => entry.digest === digest && !entry.rowOutcomes) ?? false;

    this.duplicate.set(duplicate);

    if (duplicate) {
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

  private readonly openRequestedImport = afterNextRender(() => {
    if (this.request() || this.expanded()) {
      this.telemetry?.featureOpened('import');
    }
  });
}
