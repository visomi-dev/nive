import { DOCUMENT } from '@angular/common';
import { Component, LOCALE_ID, afterNextRender, inject, signal } from '@angular/core';
import { RouterOutlet } from '@angular/router';

import { Journey } from '../../shared/journey';
import { AuthNavigation } from '../../shared/navigation';
import { Alert, Card, ThemeSwitcher } from '../../../ui';
import { LanguageSwitcher } from '../../../i18n/language-switcher/language-switcher';
import { PrivacyLink } from '../../../observability/privacy-link/privacy-link';
import { webOrigin } from '../../../shared/web-surface';

@Component({
  selector: 'app-auth-layout',
  providers: [Journey],
  imports: [PrivacyLink, RouterOutlet, ThemeSwitcher, LanguageSwitcher, Alert, Card],
  templateUrl: './auth-layout.html',
})
export class AuthLayout {
  private readonly document = inject(DOCUMENT);
  private readonly language = inject(LOCALE_ID).startsWith('es') ? 'es' : 'en';

  protected readonly site = signal('/');

  readonly navigation = inject(AuthNavigation);

  private readonly resolveSite = afterNextRender(() => {
    const origin = webOrigin(this.document, 'site-origin');

    if (origin) {
      this.site.set(new URL(`/${this.language}/`, origin).href);
    }
  });
}
