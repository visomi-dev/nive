import { describe, expect, it, vi } from 'vitest';

import { createInjector, MAIL_TRANSPORT, MAIL_ORIGIN } from '../../index';

import { AuthMail, renderMessage, type CodePurpose, type MailLocale, type SecurityNotice } from './messages';
import type { MailMessage } from './smtp';

function transport() {
  const send = vi.fn<(message: MailMessage) => Promise<void>>().mockResolvedValue(undefined);
  const mail = createInjector([
    AuthMail,
    { provide: MAIL_ORIGIN, useValue: 'https://app.example.test' },
    { provide: MAIL_TRANSPORT, useValue: { send, close: vi.fn() } },
  ]).get<AuthMail>(AuthMail);

  return { mail, send };
}

// Includes the document title, preheader, heading, body, and footer in order.
const htmlCopy = (html: string) => [...html.matchAll(/>([^<>\n]+)<\/(?:title|h1|div)>/g)].map((match) => match[1]);

describe('shared authentication mail', () => {
  it('does not send a broken branded message when its canonical origin is missing', async () => {
    const send = vi.fn();
    const mail = createInjector([
      AuthMail,
      { provide: MAIL_TRANSPORT, useValue: { send, close: vi.fn() } },
    ]).get<AuthMail>(AuthMail);

    await expect(mail.code('synthetic@example.test', 'recovery', '123456', 'en')).rejects.toThrow('mail_unavailable');

    await expect(mail.notice('synthetic@example.test', 'password_changed', 'en')).rejects.toThrow('mail_unavailable');

    expect(send).not.toHaveBeenCalled();
  });

  it('escapes dynamic email values and sanitizes transport failures', async () => {
    const message = renderMessage(
      'https://app.example.test',
      'verification',
      'en',
      ['<script>', '"quoted" & \'single\''],
      '123456',
    );

    expect(message.html).not.toContain('<script>');
    expect(message.html).toContain('&lt;script&gt;');
    expect(message.text).toContain('123456');
    expect(message.html).toContain('https://app.example.test/static/brand/email/v3/nive.png');
    expect(message.html).toContain('alt="Nive"');
    expect(message.html).not.toContain('{{');
    expect(message.text).not.toContain('/static/');
    const security = renderMessage('https://app.example.test', 'security', 'en', ['Security', 'A setting changed.']);

    expect(security.text).toContain('Recover your account');

    await expect(
      createInjector([AuthMail]).get<AuthMail>(AuthMail).code('synthetic@example.test', 'recovery', '123456', 'en'),
    ).rejects.toThrow('mail_unavailable');

    await expect(
      createInjector([AuthMail]).get<AuthMail>(AuthMail).notice('synthetic@example.test', 'password_changed', 'en'),
    ).rejects.toThrow('mail_unavailable');

    const mail = createInjector([
      AuthMail,
      { provide: MAIL_ORIGIN, useValue: 'https://app.example.test' },
      {
        provide: MAIL_TRANSPORT,
        useValue: {
          send: async () => {
            throw new Error('SYNTHETIC_SMTP_PASSWORD');
          },
          close() {
            return undefined;
          },
        },
      },
    ]).get<AuthMail>(AuthMail);

    await expect(mail.code('synthetic@example.test', 'recovery', '123456', 'en')).rejects.toThrow('mail_unavailable');

    await expect(mail.notice('synthetic@example.test', 'password_changed', 'en')).rejects.toThrow('mail_unavailable');
  });

  const verification = {
    email_verify: [
      ['Tu código de Nive', 'Escríbelo para terminar de crear tu cuenta.'],
      ['Your Nive code', 'Enter it to finish creating your account.'],
    ],
    email_change: [
      ['Confirma tu nuevo correo', 'Escribe este código para cambiar el correo de tu cuenta.'],
      ['Confirm your new email', 'Enter this code to update the email address on your Nive account.'],
    ],
    password_login: [
      ['Tu código para entrar', 'Alguien (seguramente tú) está entrando a Nive. Escribe este código para entrar.'],
      ['Your sign-in code', 'Someone (hopefully you) is signing in to Nive. Use this code to finish signing in.'],
    ],
    password_reset: [
      ['Restablece tu contraseña', 'Escribe este código para elegir una contraseña nueva.'],
      ['Reset your password', 'Use this code to set a new password.'],
    ],
    recovery: [
      ['Recupera tu cuenta', 'Escribe este código para empezar a recuperar tu cuenta.'],
      ['Recover your account', 'Enter this code to start getting back into your Nive account.'],
    ],
    google_login: [
      ['Entra a Nive con Google', 'Escribe este código para terminar de entrar con Google.'],
      ['Sign in to Nive with Google', 'Use this code to finish signing in with Google.'],
    ],
    google_link: [
      ['Vincula Google a Nive', 'Escribe este código para vincular Google a tu cuenta.'],
      ['Link Google to Nive', 'Enter this code to connect your Google account to Nive.'],
    ],
    google_reauth: [
      ['Confirma tu identidad con Google', 'Escribe este código para confirmar que eres tú.'],
      ['Confirm your identity with Google', 'Use this code to confirm it’s you.'],
    ],
    enrollment: [
      [
        'Confirma tu nueva forma de entrar',
        'Escribe este código para terminar de configurar tu nueva forma de entrar.',
      ],
      ['Confirm your new sign-in method', 'Enter this code to finish adding your new sign-in method.'],
    ],
    reauth: [
      ['Confirma que eres tú', 'Escribe este código en Nive.'],
      ['Confirm it’s you', 'Enter this code in Nive.'],
    ],
  } satisfies Record<CodePurpose, [string[], string[]]>;
  const security = {
    email_changed: [
      ['Cambió tu correo', 'El correo de tu cuenta de Nive cambió.'],
      ['Your email address changed', 'Your Nive account now uses a different email address.'],
    ],
    password_changed: [
      ['Cambió tu configuración de contraseña', 'Se agregó, cambió o quitó la contraseña de tu cuenta de Nive.'],
      ['Your password settings changed', 'A password was added, updated or removed on your Nive account.'],
    ],
    google_unlinked: [
      ['Google se desvinculó de Nive', 'Ya no puedes entrar a esta cuenta de Nive con Google.'],
      ['Google was unlinked from Nive', 'You can no longer use Google to sign in to this Nive account.'],
    ],
    totp_enabled: [
      [
        'App de autenticación activada',
        'Ya puedes usar códigos de tu app de autenticación para confirmar que eres tú.',
      ],
      ['Authenticator app added', 'You can now use codes from your authenticator app to confirm it’s you.'],
    ],
    totp_disabled: [
      ['App de autenticación eliminada', 'Tu cuenta de Nive ya no te pedirá códigos de esa app.'],
      ['Authenticator app removed', 'Nive will no longer ask for codes from that app.'],
    ],
    password_reset: [
      ['Se restableció tu contraseña', 'La contraseña de tu cuenta de Nive se reemplazó por una nueva.'],
      ['Your password was reset', 'Your Nive account now has a new password.'],
    ],
    recovery_authorized: [
      [
        'Se autorizó recuperar tu cuenta',
        'Se completaron las verificaciones para recuperar el acceso a tu cuenta de Nive.',
      ],
      ['Account recovery was approved', 'The checks to recover access to your Nive account are complete.'],
    ],
    password_recovered: [
      ['Cuenta recuperada con contraseña', 'Ya puedes entrar a Nive con la nueva contraseña.'],
      ['Account recovered with a password', 'You can now sign in to Nive with your new password.'],
    ],
    passkey_replaced: [
      ['Cambiaste tu llave de acceso', 'Ya puedes entrar a Nive con tu nueva llave de acceso.'],
      ['You replaced your passkey', 'You can now sign in to Nive with your new passkey.'],
    ],
    passkey_recovered: [
      ['Cuenta recuperada con llave de acceso', 'Ya puedes entrar a Nive con tu llave de acceso.'],
      ['Account recovered with a passkey', 'You can now sign in to Nive with your passkey.'],
    ],
  } satisfies Record<SecurityNotice, [string[], string[]]>;

  describe.each([
    {
      locale: 'es' as const,
      index: 0 as const,
      codeFooter: 'Vence en un máximo de 10 minutos. ¿No lo pediste? Puedes ignorar este correo.',
      noticeFooter: '¿No fuiste tú? Recupera tu cuenta desde la página para entrar.',
      roleDescription: 'correo electrónico',
    },
    {
      locale: 'en' as const,
      index: 1 as const,
      codeFooter: 'This code is valid for up to 10 minutes. Didn’t ask for it? You can ignore this email.',
      noticeFooter: 'Wasn’t you? Recover your account from the sign-in page now.',
      roleDescription: 'email',
    },
  ])('renders $locale email', ({ locale, index, codeFooter, noticeFooter, roleDescription }) => {
    const to = 'synthetic@example.test';
    const code = '123456';

    function expectHtmlLanguage(html: string, language: MailLocale) {
      expect(html).toContain(`<html lang="${language}"`);
      expect(html).toContain(`aria-roledescription="${roleDescription}" role="article" lang="${language}"`);
      expect(html).not.toContain('{{');
    }

    it.each(Object.keys(verification) as CodePurpose[])('renders the %s code', async (purpose) => {
      const { mail, send } = transport();
      const [subject, body] = verification[purpose][index];

      await mail.code(to, purpose, code, locale);

      expect(send).toHaveBeenCalledOnce();
      const [message] = send.mock.calls[0];

      expect(message).toMatchObject({ to, subject, text: [subject, body, code, codeFooter].join('\n\n') });
      expectHtmlLanguage(message.html, locale);
      expect(htmlCopy(message.html)).toEqual([subject, body, subject, body, code, codeFooter]);
      expect(message.html).toMatch(/class="verification-code"[^>]*background:\s*#176448/);
      expect(message.html).toMatch(/letter-spacing:\s*6px/);
      expect(message.html).toContain('@media (prefers-color-scheme: dark)');
    });

    it.each(Object.keys(security) as SecurityNotice[])('renders the %s notice', async (notice) => {
      const { mail, send } = transport();
      const [subject, body] = security[notice][index];

      await mail.notice(to, notice, locale);

      expect(send).toHaveBeenCalledOnce();
      const [message] = send.mock.calls[0];

      expect(message).toMatchObject({ to, subject, text: [subject, body, noticeFooter].join('\n\n') });
      expectHtmlLanguage(message.html, locale);
      expect(htmlCopy(message.html)).toEqual([subject, body, subject, body, noticeFooter]);
    });
  });
});
