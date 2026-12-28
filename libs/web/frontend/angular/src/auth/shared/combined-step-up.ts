import { DOCUMENT } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Service, inject } from '@angular/core';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';

import { Session } from '../session/session';

@Service()
export class CombinedStepUp {
  private readonly http = inject(HttpClient);
  private readonly session = inject(Session);
  private readonly view = inject(DOCUMENT).defaultView;
  private readonly router = inject(Router);

  async start(returnTo: string): Promise<boolean> {
    const view = this.view;

    if (!view) {
      return false;
    }

    await this.session.token();

    const { intent } = await firstValueFrom(
      this.http.post<{ intent?: string }>('/api/auth/passkeys/combined/step-up/start', {}, { transferCache: false }),
    );

    if (!intent) {
      return false;
    }

    return this.router.navigate(['/passkey/sign-in'], { queryParams: { returnTo }, fragment: intent });
  }
}
