import { AuthHttpError } from '@visomi-stack/web-backend-shared';
import { safeReturnTo } from '@nive/web-navigation';
import { inject } from '@visomi-stack/backend-shared';
import type { Request, Response } from 'express';

import { changeAuthorization } from '../change-proof/reference';
import { requireAnonymousSession, requirePrincipal, resolveMailLocale, saveSession } from '../shared/http';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { Google, type GoogleNavigation } from '../google/service';
import { SessionResponses } from '../sessions/response';
import { SecurityNotifications } from '../shared/notifications';
import { requireVaultOrigin } from '../shared/security';

import { GoogleAccountConfirmation } from './account';
import {
  googlePasskeyOptionsDto,
  type GoogleAccountBody,
  type StartGoogleInput,
  type UnlinkGoogleInput,
  type VerifyGoogleEmailInput,
} from './contract';

export class GoogleController {
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly account = inject(GoogleAccountConfirmation);
  private readonly google = inject(Google);
  private readonly notifications = inject(SecurityNotifications);
  private readonly responses = inject(SessionResponses);

  requireEnabled(): void {
    this.google.requireEnabled();
  }

  async startGoogle(request: Request, response: Response, input: StartGoogleInput) {
    const { intent, entry, returnTo, requireEmail, proof } = input.body;
    const locale = resolveMailLocale(request);
    const requested = safeReturnTo(returnTo ?? null, `/app/${locale}/`);
    const settings = { link: 'security', reauth: 'reauthenticate' } as const;
    const navigation: GoogleNavigation = {
      locale,
      entry: intent === 'login' ? (entry ?? 'sign-in') : settings[intent],
      returnTo: requested,
    };

    this.requireAuthOrigin(request);

    const pending = await this.google.start(request.sessionID, intent, request.user, {
      requireEmail,
      authorization: changeAuthorization(request, proof),
      navigation,
    });

    response.status(201).json(pending);
  }

  async callback(request: Request, response: Response): Promise<void> {
    const { code, state, error } = request.query;
    let navigation: GoogleNavigation = { locale: 'en', entry: 'sign-in', returnTo: null };

    this.requireEnabled();

    try {
      const claim = await this.google.claimRedirect(
        request.sessionID,
        typeof state === 'string' ? state : '',
        request.user,
      );

      navigation = claim.redirect;

      if (error !== undefined || typeof code !== 'string' || !code || code.length > 4096 || !claim.valid) {
        redirectFailed(response, navigation);

        return;
      }

      const completed = await this.google.exchange(request.sessionID, claim, code, request.user);

      if (completed.pending) {
        request.session.googlePending = {
          ...completed.pending,
          expiresAt: completed.pending.expiresAt.toISOString(),
          entry: navigation.entry,
        };

        await saveSession(request);

        const path = completed.pending.factor === 'account' ? '/auth/google/confirm' : pendingPath[navigation.entry];

        redirectApp(response, navigation, path, navigation.returnTo ? { returnTo: navigation.returnTo } : {});

        return;
      }

      await this.responses.establish(request, completed.user);

      redirectApp(response, navigation, navigation.returnTo ?? defaultSuccess[navigation.entry]);
    } catch {
      redirectFailed(response, navigation);
    }
  }

  pendingGoogle(request: Request, response: Response): void {
    this.requireAuthOrigin(request);

    const pending = request.session.googlePending;

    response.json({ pending: pending && Date.parse(pending.expiresAt) > Date.now() ? pending : null });
  }

  async verifyGoogleEmail(request: Request, response: Response, input: VerifyGoogleEmailInput) {
    this.requireAuthOrigin(request);
    const completed = await this.google.emailComplete(
      request.sessionID,
      input.body.flowId,
      input.body.code,
      request.user,
    );

    if (completed.pending) {
      const entry = request.session.googlePending?.entry ?? 'sign-in';

      request.session.googlePending = {
        ...completed.pending,
        expiresAt: completed.pending.expiresAt.toISOString(),
        entry,
      };

      await saveSession(request);

      response.status(202).json(completed.pending);
    } else {
      await this.responses.send(request, response, completed.user);
    }
  }

  async cancel(request: Request, response: Response, { body }: { body: GoogleAccountBody<'cancel'> }) {
    this.requireAccountOrigin(request);

    await this.account.cancel(request.sessionID, body.flowId);

    if (request.session.googlePending?.flowId === body.flowId) {
      delete request.session.googlePending;

      await saveSession(request);
    }

    response.json({ cancelled: true });
  }

  async passwordStart(request: Request, response: Response, { body }: { body: GoogleAccountBody<'passwordStart'> }) {
    this.requireAccountOrigin(request);
    const pending = await this.account.passwordStart(
      request.sessionID,
      body.flowId,
      body.password,
      resolveMailLocale(request),
    );

    response.status(202).json(pending);
  }

  async passwordVerify(request: Request, response: Response, { body }: { body: GoogleAccountBody<'passwordVerify'> }) {
    this.requireAccountOrigin(request);
    const send = await this.account.passwordVerify(request.sessionID, body.flowId, body.factor, (tx, user) =>
      this.responses.stageRotation(tx, request, response, user),
    );

    send();
  }

  async passkeyStart(request: Request, response: Response, { body }: { body: GoogleAccountBody<'passkeyStart'> }) {
    this.requireAccountOrigin(request);
    const launch = await this.account.passkeyStart(request.sessionID, body);

    response.json(launch);
  }

  async passkeyOptions(request: Request, response: Response, { body }: { body: GoogleAccountBody<'passkeyOptions'> }) {
    requireVaultOrigin(request, this.config);
    const options = await this.account.passkeyOptions(request.sessionID, body);

    response.json(googlePasskeyOptionsDto.parse(options));
  }

  async passkeyAssert(request: Request, response: Response, { body }: { body: GoogleAccountBody<'passkeyAssert'> }) {
    requireVaultOrigin(request, this.config);
    const result = await this.account.passkeyAssert(request.sessionID, body);

    response.json(result);
  }

  async passkeyComplete(
    request: Request,
    response: Response,
    { body }: { body: GoogleAccountBody<'passkeyComplete'> },
  ) {
    this.requireAccountOrigin(request);
    const send = await this.account.passkeyComplete(request.sessionID, body, (tx, user) =>
      this.responses.stageRotation(tx, request, response, user),
    );

    send();
  }

  async unlinkGoogle(request: Request, response: Response, input: UnlinkGoogleInput) {
    const user = requirePrincipal(request);
    const updated = await this.google.unlink(
      request.sessionID,
      user,
      input.params.id,
      changeAuthorization(request, input.body.proof),
    );
    const notificationSent = await this.notifications.notify(user.email, 'google_unlinked', resolveMailLocale(request));

    await this.responses.send(request, response, updated, { notificationSent });
  }

  private requireAccountOrigin(request: Request) {
    this.requireAuthOrigin(request);
    requireAnonymousSession(request);
  }

  private requireAuthOrigin(request: Request) {
    const origin = this.config.origin;

    if (origin && request.get('origin') !== origin) {
      throw new AuthHttpError(403, 'permission_denied');
    }
  }
}

const defaultSuccess: Record<GoogleNavigation['entry'], string> = {
  'sign-in': '/home',
  'sign-up': '/home',
  'other-sign-in': '/home',
  'other-sign-up': '/home',
  security: '/security/google',
  reauthenticate: '/security',
};

const failurePath: Record<GoogleNavigation['entry'], string> = {
  'sign-in': '/passkey/sign-in',
  'sign-up': '/passkey/sign-up',
  'other-sign-in': '/auth/sign-in/other',
  'other-sign-up': '/auth/sign-up/other',
  security: '/security/google',
  reauthenticate: '/auth/reauthenticate',
};

const pendingPath: Record<GoogleNavigation['entry'], string> = {
  'sign-in': '/auth/google/verify-email',
  'sign-up': '/auth/google/verify-email',
  'other-sign-in': '/auth/google/verify-email',
  'other-sign-up': '/auth/google/verify-email',
  security: '/security/google',
  reauthenticate: '/auth/reauthenticate',
};

function redirectFailed(response: Response, navigation: GoogleNavigation): void {
  const { returnTo } = navigation;

  redirectApp(response, navigation, failurePath[navigation.entry], { google: 'failed', ...(returnTo && { returnTo }) });
}

function redirectApp(
  response: Response,
  navigation: GoogleNavigation,
  path: string,
  parameters?: Record<string, string>,
): void {
  const target = new URL(`/app/${navigation.locale}${path}`, 'https://internal.invalid');

  for (const [name, value] of Object.entries(parameters ?? {})) {
    target.searchParams.set(name, value);
  }

  response
    .status(303)
    .location(target.pathname + target.search + target.hash)
    .end();
}
