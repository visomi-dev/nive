import { Component, input, linkedSignal, output, signal } from '@angular/core';
import { disabled, email, form, FormField, required, submit } from '@angular/forms/signals';

import { Button, Field, Input } from '../../../ui';
import { emailMessage, requiredMessage, focusInvalid } from '../form-errors';

@Component({
  selector: 'app-email-entry',
  imports: [Button, Field, Input, FormField],
  host: { class: 'block min-w-0' },
  templateUrl: './email-entry.html',
})
export class EmailEntry {
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Kebab-case template input.
  readonly initialValue = input('', { alias: 'initial-value' });
  readonly busy = input(false);
  readonly loading = input(false);
  readonly label = input($localize`:@@authContinue:Continue`);
  readonly confirmed = output<string>();

  readonly model = linkedSignal(() => ({ email: this.initialValue() }));
  readonly attempted = signal(false);

  readonly fields = form(this.model, (path) => {
    required(path.email, { message: requiredMessage });
    email(path.email, { message: emailMessage });
    disabled(path, { when: () => this.busy() });
  });

  readonly emailLabel = $localize`:@@authEmail:Email address`;

  send(event: Event): void {
    event.preventDefault();
    this.attempted.set(true);
    void submit(this.fields, {
      action: async () => {
        this.confirmed.emit(this.model().email.trim());
      },
      onInvalid: focusInvalid,
    });
  }
}
