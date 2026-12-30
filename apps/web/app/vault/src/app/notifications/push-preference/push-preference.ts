import { ChangeDetectionStrategy, Component, DestroyRef, afterNextRender, inject } from '@angular/core';
import { Button, Toggle } from '@nive/web-angular/ui';

import { PushGuidance } from '../push-guidance/push-guidance';
import { PushPreferences } from '../push-preferences';

@Component({
  selector: 'app-push-preference',
  imports: [Button, PushGuidance, Toggle],
  templateUrl: './push-preference.html',
  styleUrl: './push-preference.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PushPreference {
  private readonly destroy = inject(DestroyRef);

  protected readonly push = inject(PushPreferences);

  protected change(event: Event): void {
    event.preventDefault();
    void this.push.toggle(!this.push.on());
  }

  private readonly setup = afterNextRender(() => {
    this.destroy.onDestroy(this.push.open());
  });
}
