import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import { Card } from '../layout/card';

import { Skeleton } from './skeleton';

@Component({
  selector: 'app-loading-skeleton',
  imports: [Card, Skeleton],
  templateUrl: './loading-skeleton.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block min-w-0', 'aria-busy': 'true', 'data-loading-skeleton': '' },
})
export class LoadingSkeleton {
  readonly shape = input.required<'form' | 'cards' | 'rows' | 'table' | 'summary'>();
}
