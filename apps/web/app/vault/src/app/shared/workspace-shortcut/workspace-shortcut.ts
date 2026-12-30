import { ChangeDetectionStrategy, Component, input } from '@angular/core';

@Component({
  selector: 'a[app-workspace-shortcut]',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'workspace-shortcut ui-focus-ring' },
  template: `
    <span class="workspace-shortcut-icon" aria-hidden="true">
      <svg
        class="size-5 shrink-0"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path [attr.d]="icon()" />
      </svg>
    </span>
    <ng-content />
  `,
})
export class WorkspaceShortcut {
  readonly icon = input.required<string>();
}
