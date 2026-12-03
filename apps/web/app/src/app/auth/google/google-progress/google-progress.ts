import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import { Loader, Text } from '../../../ui';

@Component({
  selector: 'app-google-progress',
  imports: [Loader, Text],
  templateUrl: './google-progress.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'absolute inset-x-0 top-0' },
})
export class GoogleProgress {
  readonly active = input.required<boolean>();
  readonly intent = input<'login' | 'link' | 'reauth'>('login');
}
