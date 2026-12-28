import { RouterLink, type UrlTree } from '@angular/router';
import { GoogleButton } from '@nive/web-angular/auth/google/google-button/google-button';
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { Component, input, output } from '@angular/core';
import type { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { Button, Heading, Link, Text } from '@nive/web-angular/ui';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';

export type PasskeyEntryLinks = { other: UrlTree; recovery: UrlTree; signup: UrlTree };

@Component({
  selector: 'app-passkey-entry',
  imports: [RouterLink, AuthFeedback, Button, Heading, Link, Text, NavigationHeading, ActionRow, GoogleButton],
  templateUrl: './passkey-entry.html',
})
export class PasskeyEntry {
  readonly links = input.required<PasskeyEntryLinks>();
  readonly google = input(false);
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Kebab-case template input.
  readonly googleFailed = input(false, { alias: 'google-failed' });
  readonly feedback = input<Action>();
  readonly ready = input(false);
  readonly locked = input(false);
  readonly busy = input(false);
  readonly entering = input(false);
  readonly submitted = output<void>();
  readonly leaving = output<void>();
}
