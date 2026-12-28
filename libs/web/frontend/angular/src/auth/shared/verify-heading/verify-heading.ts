import { Component, input } from '@angular/core';

import { NavigationHeading } from '../../../shared/navigation-heading';
import { Heading, Text } from '../../../ui';

@Component({
  selector: 'app-verify-heading',
  imports: [Heading, NavigationHeading, Text],
  template: `
    <header class="grid gap-2">
      <h1 appUI appNavigationHeading i18n="@@shortVerifyTitle">Check your email</h1>

      @if (email(); as address) {
        <p appUI tone="muted" i18n="@@shortVerifyCodeSent">Enter the 6-digit code we sent to:</p>

        <p appUI class="font-medium wrap-anywhere">{{ address }}</p>
      }
    </header>
  `,
})
export class VerifyHeading {
  readonly email = input<string | null>();
}
