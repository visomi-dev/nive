import { Component, computed, input } from '@angular/core';

export const chartIconPath = 'M3 20h18M6 16v-4m6 4V8m6 8V4';

export const actionRowIcons = {
  password: 'M7 11h10a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2ZM8 11V8a4 4 0 0 1 8 0v3m-4 4v1',
  recovery: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM9.5 9a2.5 2.5 0 1 1 4.2 1.8c-1 .9-1.7 1.2-1.7 2.7m0 3h.01',
  passkey:
    'M4 8V5a1 1 0 0 1 1-1h3m8 0h3a1 1 0 0 1 1 1v3m0 8v3a1 1 0 0 1-1 1h-3m-8 0H5a1 1 0 0 1-1-1v-3m4-7v1m8-1v1m-7 5a4 4 0 0 0 6 0',
  pin: 'M7 7h.01M12 7h.01M17 7h.01M7 12h.01M12 12h.01M17 12h.01M7 17h.01M12 17h.01M17 17h.01',
  assistant: 'M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9l-5 3v-3a2 2 0 0 1-1-2V7a2 2 0 0 1 2-2Zm3 6h.01m4 0h.01m4 0h.01',
  budget: 'M12 3a9 9 0 1 0 9 9A9 9 0 0 0 12 3Zm0 0v9l6 6M3 12h9',
  goal: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-5 0a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  debt: 'M3 6h18v13H3zM3 10h18m-15 5h4',
  basket: 'M3 10h18l-3 10H6zM7 10l5-7 5 7m-7 3v4m4-4v4',
  repeat: 'M4 11a8 8 0 0 1 14-5l2 2m0-5v5h-5M20 13a8 8 0 0 1-14 5l-2-2m0 5v-5h5',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4',
  expense: 'M4 12h16',
  income: 'M4 12h16m-8-8v16',
  transfer: 'M3 8h17l-4-4M21 16H4l4 4',
  account: 'M20 8V5L4 8v12h17V8H4m17 4h-6v4h6',
  edit: 'M4 16v4h4L20 8l-4-4L4 16Zm9-9 4 4',
  settings: 'M4 6h16M4 12h16M4 18h16M8 4v4m8 2v4m-8 2v4',
  archive: 'M4 8h16V4H4v4Zm1 0v12h14V8m-10 4h6',
  invite: 'M14 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM3 20a7 7 0 0 1 14 0m2-12v6m-3-3h6',
  close: 'm6 6 12 12M18 6 6 18',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  chart: chartIconPath,
  details: 'M5 5h14v14H5zM8 9h8m-8 3h8m-8 3h5',
  shop: 'M4 10l2-5h12l2 5v2a2 2 0 0 1-4 0 2 2 0 0 1-4 0 2 2 0 0 1-4 0 2 2 0 0 1-4 0zm2 4v5h12v-5m-8 5v-4h4v4',
  statement: 'M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10Zm0 0v7h7M8 14h8m-8 3h8',
} as const;

@Component({
  selector: 'a[app-action-row], button[app-action-row], summary[app-action-row]',
  host: { '[class]': 'classes()' },
  styles: `
    :host:is(button.workspace-row) {
      border-inline-width: 0;
      border-block-start-width: 0;
      border-radius: 0;
      padding-inline: 0;
    }
    :host:is(summary) {
      cursor: pointer;
      list-style: none;
    }
    :host:is(summary)::-webkit-details-marker {
      display: none;
    }
    :host:is(details[open] > summary, [aria-expanded='true']) .menu-chevron {
      rotate: 90deg;
    }
    :host([aria-busy='true']) .menu-chevron {
      visibility: hidden;
    }
  `,
  templateUrl: './action-row.html',
})
export class ActionRow {
  readonly row = input(true);

  protected readonly classes = computed(() => (this.row() ? 'workspace-row ui-focus-ring' : ''));

  protected readonly icons = actionRowIcons;

  readonly icon = input.required<keyof typeof actionRowIcons>();
}
