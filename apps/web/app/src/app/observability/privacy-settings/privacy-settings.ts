import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  LOCALE_ID,
  afterNextRender,
  inject,
  signal,
} from '@angular/core';

import { NavigationHeading } from '../../shared/navigation-heading';
import { Card, Heading, Link, Text, Toggle } from '../../ui';
import { BROWSER_ERROR_REPORTER } from '../browser-telemetry';

import { browserPrivacyCopy } from '@visomi-stack/web-shared-observability';

@Component({
  selector: 'app-privacy-settings',
  imports: [Card, Heading, Link, NavigationHeading, Text, Toggle],
  templateUrl: './privacy-settings.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PrivacySettings {
  private readonly consent = inject(BROWSER_ERROR_REPORTER, { optional: true })?.consent;
  private readonly destroyRef = inject(DestroyRef);
  private readonly locale = inject(LOCALE_ID).startsWith('es') ? 'es' : 'en';

  protected readonly checked = signal(false);
  protected readonly blocked = signal(false);
  protected readonly ready = signal(false);

  protected readonly copy = browserPrivacyCopy[this.locale];
  protected readonly policyUrl = `/${this.locale}/privacy/`;

  protected choose(): void {
    const consent = this.consent;

    if (consent) {
      consent.decide(!consent.permit());
    }
  }

  private readonly initialize = afterNextRender(() => {
    const consent = this.consent;

    if (!consent) {
      return;
    }

    const refresh = () => {
      this.checked.set(Boolean(consent.permit()));
      this.blocked.set(consent.blocked());
    };

    refresh();
    this.ready.set(true);
    this.destroyRef.onDestroy(consent.subscribe(refresh));
  });
}
