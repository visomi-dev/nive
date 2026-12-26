import { Component, inject } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { firstPasskeyReturnTo } from '@nive/web-angular/auth/session/navigation';
import { LinkButton } from '@nive/web-angular/ui';

@Component({
  selector: 'app-create-passkey-link',
  imports: [LinkButton, RouterLink],
  template: `
    <a
      appUI="button"
      class="w-full sm:w-fit"
      routerLink="/vault/passkeys/create"
      [queryParams]="returnQuery()"
      i18n="@@vaultPasskeyStepCreate"
      >Create my passkey</a
    >
  `,
})
export class CreatePasskeyLink {
  private readonly router = inject(Router);

  protected returnQuery() {
    return { returnTo: firstPasskeyReturnTo(this.router.url) };
  }
}
