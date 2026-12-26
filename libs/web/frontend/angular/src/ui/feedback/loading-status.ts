import { ChangeDetectionStrategy, Component, input, signal } from '@angular/core';

import { delayedLoading } from './delayed-loading';

@Component({
  selector: 'app-loading-status',
  template: `
    <div aria-busy="true">
      <p class="invisible">{{ label() }}</p>
    </div>

    <p class="absolute inset-0" role="status">
      @if (visible()) {
        {{ label() }}
      }
    </p>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'relative block' },
})
export class LoadingStatus {
  protected readonly visible = delayedLoading(signal(true));

  readonly label = input.required<string>();
}
