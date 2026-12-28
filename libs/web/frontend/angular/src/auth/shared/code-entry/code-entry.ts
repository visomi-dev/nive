import {
  Component,
  booleanAttribute,
  computed,
  effect,
  input,
  output,
  signal,
  untracked,
  type OnChanges,
  type SimpleChanges,
} from '@angular/core';
import { disabled, form, FormField, pattern, required, submit } from '@angular/forms/signals';

import { Button, Field, Input, Loader, PinInput } from '../../../ui';
import { codeLength, codeMessage, requiredMessage, focusInvalid } from '../form-errors';

@Component({
  selector: 'app-code-entry',
  imports: [Button, Field, Input, Loader, PinInput, FormField],
  host: { class: 'block min-w-0' },
  templateUrl: './code-entry.html',
})
export class CodeEntry implements OnChanges {
  private readonly submitted = signal(false);

  readonly backup = input(false);
  readonly autoSubmit = input(false, { alias: 'auto-submit', transform: booleanAttribute });
  protected readonly automatic = computed(() => this.autoSubmit() && !this.backup());

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Kebab-case template input.
  readonly submitLabel = input($localize`:@@authVerify:Verify`, { alias: 'submit-label' });
  readonly busy = input(false);
  readonly loading = input(false);
  readonly confirmed = output<string>();

  readonly model = signal({ code: '' });
  readonly attempted = signal(false);

  readonly fields = form(
    this.model,
    (path) => {
      required(path.code, { message: requiredMessage });
      pattern(path.code, /^\d{6}$/, { when: () => !this.backup(), message: codeMessage });
      disabled(path, { when: () => this.busy() });
    },
    { name: 'verification' },
  );

  readonly codeLength = codeLength;
  readonly label = $localize`:@@authVerificationCode:Verification code`;

  ngOnChanges(changes: SimpleChanges<CodeEntry>): void {
    if (changes.backup) {
      this.reset();
    }
  }

  protected verify(event: Event): void {
    event.preventDefault();

    if (!this.automatic()) {
      this.submitCode();
    }
  }

  protected complete(): void {
    if (this.automatic()) {
      this.submitCode();
    }
  }

  private submitCode(): void {
    if (this.busy() || this.submitted() || this.fields().submitting()) {
      return;
    }

    this.fields.code().value.update((value) => value.replaceAll(/\s/g, ''));
    this.attempted.set(true);
    void submit(this.fields, {
      action: async () => {
        this.submitted.set(true);
        this.confirmed.emit(this.model().code);
      },
      onInvalid: focusInvalid,
    });
  }

  private reset(): void {
    this.fields().reset({ code: '' });
    this.attempted.set(false);
    this.submitted.set(false);
  }

  // The view effect sees the parent's busy binding after it has handled confirmed.
  private readonly resetWhenIdle = effect(() => {
    if (this.submitted() && !this.busy()) {
      untracked(() => this.reset());
    }
  });
}
