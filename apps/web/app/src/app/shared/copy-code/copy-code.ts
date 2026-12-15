import { Component, DOCUMENT, inject, input, linkedSignal } from '@angular/core';

import { Button } from '../../ui';

@Component({
  selector: 'app-copy-code',
  host: { class: 'block min-w-0' },
  imports: [Button],
  templateUrl: './copy-code.html',
})
export class CopyCode {
  private readonly document = inject(DOCUMENT);

  readonly code = input.required<string>();
  protected readonly announcement = linkedSignal({ source: this.code, computation: () => '' });

  readonly label = input.required<string>();
  readonly wrap = input(false);

  protected async copy(): Promise<void> {
    const code = this.code();

    try {
      await this.document.defaultView!.navigator.clipboard.writeText(code);

      if (this.code() === code) {
        this.announcement.set($localize`:@@onboardingCopied:Copied to the clipboard.`);
      }
    } catch {
      if (this.code() === code) {
        this.announcement.set($localize`:@@onboardingCopyFailed:Select the text and copy it manually.`);
      }
    }
  }
}
