import { ChangeDetectionStrategy, Component, booleanAttribute, computed, input } from '@angular/core';

import { Card } from '../layout/card';

import { Skeleton } from './skeleton';
import { delayedLoading } from './delayed-loading';

@Component({
  selector: 'app-loading-skeleton',
  imports: [Card, Skeleton],
  templateUrl: './loading-skeleton.html',
  styles: '.pending > * { visibility: hidden; }',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'block min-w-0',
    '[attr.aria-busy]': 'delayed() ? null : true',
    '[attr.data-loading-skeleton]': 'visible() ? "" : null',
  },
})
export class LoadingSkeleton {
  readonly delayed = input(false, { transform: booleanAttribute });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Kebab-case template input.
  readonly waitKey = input<unknown>(undefined, { alias: 'wait-key' });

  private readonly elapsed = delayedLoading(this.delayed, this.waitKey);

  protected readonly visible = computed(() => !this.delayed() || this.elapsed());

  readonly shape = input.required<'form' | 'cards' | 'rows' | 'table' | 'summary' | 'line'>();
}
