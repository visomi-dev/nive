import { inject } from '@visomi-stack/backend-shared';
import type { Request, Response } from 'express';

import { requirePrincipal } from '../shared/http';
import { Methods } from '../methods/service';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';

export class MethodsController {
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly methods = inject(Methods);

  async getProviders(_request: Request, response: Response): Promise<void> {
    let combinedPasskeySignIn = this.config.singlePasskeySignup !== 'off';

    if (!combinedPasskeySignIn) {
      const exists = await this.methods.hasCombinedPasskeys();

      combinedPasskeySignIn = exists;
    }

    response.json({
      passkey: true,
      ...(combinedPasskeySignIn && { combinedPasskeySignIn: true }),
      ...(this.config.singlePasskeySignup === 'on' && { singlePasskeySignup: true }),
      password: true,
      google: { enabled: Boolean(this.config.googleClientId), clientId: this.config.googleClientId ?? null },
      totp: Boolean(this.config.totpKey),
    });
  }

  async getMethods(request: Request, response: Response) {
    const methods = await this.methods.overview(
      requirePrincipal(request),
      request.sessionID,
      request.session.totpEnrolled,
    );

    response.json(methods);
  }
}
