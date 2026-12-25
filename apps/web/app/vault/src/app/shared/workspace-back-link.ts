import { ChangeDetectionStrategy, Component } from '@angular/core';

@Component({
  selector: 'a[app-workspace-back-link]',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'inline-flex min-h-11 min-w-11 w-fit items-center gap-1' },
  template: `
    <svg
      aria-hidden="true"
      class="size-4 shrink-0"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="m15 6-6 6 6 6" />
    </svg>

    <span><ng-content /></span>
  `,
})
export class WorkspaceBackLink {}
