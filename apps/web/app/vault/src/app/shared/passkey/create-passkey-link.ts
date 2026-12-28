import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { Component, booleanAttribute, inject, input } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { firstPasskeyReturnTo } from '@nive/web-angular/auth/session/navigation';
import { LinkButton } from '@nive/web-angular/ui';

@Component({
  selector: 'app-create-passkey-link',
  imports: [ActionRow, LinkButton, RouterLink],
  template: `
    @if (row()) {
      <a app-action-row icon="passkey" routerLink="/vault/passkeys/create" [queryParams]="returnQuery()">
        <ng-container i18n="@@vaultPrfSetup">Use fingerprint or face</ng-container>
      </a>
    } @else {
      <a
        appUI="button"
        class="w-full sm:w-fit"
        routerLink="/vault/passkeys/create"
        [queryParams]="returnQuery()"
        i18n="@@vaultPasskeyStepCreate"
        >Create my passkey</a
      >
    }
  `,
})
export class CreatePasskeyLink {
  private readonly router = inject(Router);

  readonly row = input(false, { transform: booleanAttribute });

  protected returnQuery() {
    return { returnTo: firstPasskeyReturnTo(this.router.url) };
  }
}
