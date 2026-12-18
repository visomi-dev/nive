import { ChangeDetectionStrategy, Component } from '@angular/core';

import { Loader } from './loader';

@Component({
  selector: 'app-centered-loader',
  imports: [Loader],
  template: `
    <div role="status" class="grid min-h-48 place-content-center justify-items-center gap-3 text-center">
      <span appUI="loader" class="size-12" aria-hidden="true"></span>
      <ng-content />
    </div>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
})
export class CenteredLoader {}
