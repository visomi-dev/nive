import { Component, input } from '@angular/core';

const icons = {
  password: 'M7 11h10a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2ZM8 11V8a4 4 0 0 1 8 0v3m-4 4v1',
  recovery: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM9.5 9a2.5 2.5 0 1 1 4.2 1.8c-1 .9-1.7 1.2-1.7 2.7m0 3h.01',
  passkey:
    'M4 8V5a1 1 0 0 1 1-1h3m8 0h3a1 1 0 0 1 1 1v3m0 8v3a1 1 0 0 1-1 1h-3m-8 0H5a1 1 0 0 1-1-1v-3m4-7v1m8-1v1m-7 5a4 4 0 0 0 6 0',
  pin: 'M7 7h.01M12 7h.01M17 7h.01M7 12h.01M12 12h.01M17 12h.01M7 17h.01M12 17h.01M17 17h.01',
  assistant: 'M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9l-5 3v-3a2 2 0 0 1-1-2V7a2 2 0 0 1 2-2Zm3 6h.01m4 0h.01m4 0h.01',
  statement: 'M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10Zm0 0v7h7M8 14h8m-8 3h8',
} as const;

@Component({
  selector: 'a[app-action-row], button[app-action-row]',
  host: { class: 'workspace-row ui-focus-ring' },
  templateUrl: './action-row.html',
})
export class ActionRow {
  protected readonly icons = icons;

  readonly icon = input.required<keyof typeof icons>();
}
