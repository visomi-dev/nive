import { Component, booleanAttribute, inject, input } from '@angular/core';

import { Button } from '../../../ui';
import type { ChangeProofRef } from '../../shared/change-proof/change-proof';
import { Action } from '../../shared/action';
import { AuthFeedback } from '../../shared/feedback/feedback';
import { AuthHttp } from '../../shared/http';
import { AuthNavigation } from '../../shared/navigation';
import { Google, type GoogleEntry, type GoogleIntent } from '../google';

@Component({
  selector: 'app-google-button',
  imports: [Button, AuthFeedback],
  providers: [Action, AuthHttp, Google],
  host: { class: 'flex w-full min-w-0 flex-col gap-3' },
  templateUrl: './google-button.html',
})
export class GoogleButton {
  private readonly google = inject(Google);
  private readonly navigation = inject(AuthNavigation);

  protected readonly action = inject(Action);

  readonly intent = input<GoogleIntent>('login');
  readonly entry = input<GoogleEntry>('sign-in');
  readonly tall = input(false, { transform: booleanAttribute });
  readonly checking = input(false);
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Kebab-case template input.
  readonly requireEmail = input(false, { alias: 'require-email' });
  readonly proof = input<ChangeProofRef>();
  readonly disabled = input(false);

  protected open(): void {
    const intent = this.intent();
    const returnTo = this.navigation.returnPath() ?? (intent === 'link' ? '/security/google' : null);

    void this.action.run(
      () => this.google.redirect(intent, returnTo, this.entry(), this.proof(), this.requireEmail()),
      { name: 'provider' },
    );
  }
}
