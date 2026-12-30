import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import { PushPreferences } from '../push-preferences';

@Component({
  selector: 'app-push-guidance',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  templateUrl: './push-guidance.html',
})
export class PushGuidance {
  protected readonly push = inject(PushPreferences);
}
