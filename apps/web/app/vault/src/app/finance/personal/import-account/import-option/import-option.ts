import { Component, input, output } from '@angular/core';

@Component({
  selector: 'app-import-option',
  template: `
    <label class="workspace-form-card import-option">
      <input
        type="radio"
        class="mt-1 size-4 shrink-0 accent-(--nive-brand)"
        [name]="group()"
        [checked]="checked()"
        (change)="selected.emit()"
        required
      />

      <span class="min-w-0">
        <span class="block font-semibold">{{ title() }}</span>

        @if (description()) {
          <span class="workspace-entry-context block">{{ description() }}</span>
        }

        @if (nearest()) {
          <span
            class="import-option-nearest mt-2 inline-block rounded-full px-2 py-0.5 text-xs font-semibold"
            i18n="@@importNearestDate"
          >
            Closest date
          </span>
        }
      </span>

      <svg
        class="import-option-check size-5"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="m5 12 4 4L19 6" />
      </svg>
    </label>
  `,
  styles: `
    .import-option {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      gap: 0.875rem;
      align-items: start;
      padding: 0.75rem 0.875rem;
      min-block-size: 2.75rem;
      border: 1px solid color-mix(in srgb, var(--nive-muted) 32%, transparent);
      cursor: pointer;
      overflow-wrap: anywhere;
    }

    .import-option input:not(:checked) {
      border-radius: 50%;
      outline: 1px solid var(--nive-muted);
      outline-offset: -1px;
    }

    .import-option:has(:checked) {
      border-color: var(--nive-brand);
      background: color-mix(in srgb, var(--nive-brand) 10%, var(--nive-surface));
    }

    .import-option:has(:focus-visible) {
      outline: 2px solid var(--nive-brand);
      outline-offset: 2px;
    }

    .import-option-check {
      visibility: hidden;
      color: var(--nive-brand);
    }

    .import-option:has(:checked) .import-option-check {
      visibility: visible;
    }

    .import-option-nearest {
      background: var(--color-lime-200);
      color: var(--color-lime-950);
    }
  `,
})
export class ImportOption {
  readonly title = input.required<string>();
  readonly description = input('');
  readonly nearest = input(false);
  readonly group = input.required<string>();
  readonly checked = input.required<boolean>();
  readonly selected = output<void>();
}
