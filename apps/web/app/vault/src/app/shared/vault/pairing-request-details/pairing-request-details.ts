import { DatePipe } from '@angular/common';
import { Component, LOCALE_ID, computed, inject, input } from '@angular/core';
import type { PairingOrigin } from '@visomi-stack/shared-db';
import { Alert } from '@nive/web-angular/ui';

@Component({
  selector: 'app-pairing-request-details',
  imports: [Alert, DatePipe],
  templateUrl: './pairing-request-details.html',
})
export class PairingRequestDetails {
  private readonly locale = inject(LOCALE_ID);

  protected readonly unknown = $localize`:@@vaultPairingUnknown:Unknown`;

  readonly origin = input.required<PairingOrigin | null>();
  protected readonly device = computed(() => {
    switch (this.origin()?.device) {
      case 'desktop':
        return $localize`:@@vaultPairingDesktop:Desktop`;
      case 'phone':
        return $localize`:@@vaultPairingPhone:Phone`;
      case 'tablet':
        return $localize`:@@vaultPairingTablet:Tablet`;
      default:
        return this.unknown;
    }
  });
  protected readonly country = computed(() => {
    const country = this.origin()?.country;

    return country && new Intl.DisplayNames([this.locale], { type: 'region', fallback: 'none' }).of(country);
  });
}
