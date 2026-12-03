import type { ElementRef } from '@angular/core';
import { Component, afterRenderEffect, input, viewChild } from '@angular/core';

import { Alert, Loader } from '../../../ui';
import type { Action } from '../action';

@Component({
  selector: 'app-auth-feedback',
  imports: [Alert, Loader],
  templateUrl: './feedback.html',
  host: {
    class: 'block min-w-0 space-y-3',
    '[hidden]': '!action().error() && !action().notice() && !action().busy()',
    '[class.sr-only]': '(!indicator() || action().pending() !== null) && !action().error() && !action().notice()',
  },
})
export class AuthFeedback {
  private readonly alert = viewChild<ElementRef<HTMLElement>>('error');

  private focusedAction: Action | null = null;
  private focusedVersion = 0;

  readonly action = input.required<Action>();
  readonly indicator = input(true);

  private readonly renderEffect = afterRenderEffect({
    write: () => {
      const action = this.action();
      const version = action.errorFocus();
      const alert = this.alert();

      if (!(version && alert && (action !== this.focusedAction || version !== this.focusedVersion))) {
        return;
      }

      this.focusedAction = action;
      this.focusedVersion = version;
      alert.nativeElement.focus();
    },
  });
}
