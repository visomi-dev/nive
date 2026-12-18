import { Component, inject } from '@angular/core';
import { RouterOutlet } from '@angular/router';

import { Journey } from '../../shared/journey';
import { AuthNavigation } from '../../shared/navigation';
import { Alert, Card, ThemeSwitcher } from '../../../ui';
import { LanguageSwitcher } from '../../../i18n/language-switcher/language-switcher';
import { PrivacyLink } from '../../../observability/privacy-link/privacy-link';

@Component({
  selector: 'app-auth-layout',
  providers: [Journey],
  imports: [PrivacyLink, RouterOutlet, ThemeSwitcher, LanguageSwitcher, Alert, Card],
  templateUrl: './auth-layout.html',
})
export class AuthLayout {
  readonly navigation = inject(AuthNavigation);
}
