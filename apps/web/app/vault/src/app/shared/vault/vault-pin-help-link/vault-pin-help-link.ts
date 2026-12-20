import { Component, LOCALE_ID, inject } from '@angular/core';
import { Link } from '@nive/web-angular/ui';

@Component({
  selector: 'app-vault-pin-help-link',
  imports: [Link],
  template: ` <a appUI [href]="url" target="_blank" rel="noopener" i18n="@@vaultPinHelpLink">Read about PIN risks</a> `,
})
export class VaultPinHelpLink {
  private readonly locale = inject(LOCALE_ID).startsWith('es') ? 'es' : 'en';

  protected readonly url = `/${this.locale}/help/#vault-pin`;
}
