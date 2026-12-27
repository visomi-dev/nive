import { DOCUMENT } from '@angular/common';
import { Component, LOCALE_ID, afterNextRender, inject, signal } from '@angular/core';

import { ThemeSwitcher } from '../../../ui';
import { LanguageSwitcher } from '../../../i18n/language-switcher/language-switcher';
import { PrivacyLink } from '../../../observability/privacy-link/privacy-link';
import { DocumentNavigation } from '../../../shared/document-navigation';
import { BrandMark } from '../../../shared/brand-mark/brand-mark';
import { webOrigin } from '../../../shared/web-surface';

@Component({
  selector: 'app-auth-shell',
  imports: [PrivacyLink, ThemeSwitcher, LanguageSwitcher, BrandMark],
  templateUrl: './auth-shell.html',
})
export class AuthShell {
  private readonly document = inject(DOCUMENT);
  private readonly language = inject(LOCALE_ID).startsWith('es') ? 'es' : 'en';

  protected readonly departing = inject(DocumentNavigation).pending;

  protected readonly site = signal('/');

  private readonly resolveSite = afterNextRender(() => {
    const origin = webOrigin(this.document, 'site-origin');

    if (origin) {
      this.site.set(new URL(`/${this.language}/`, origin).href);
    }
  });
}
