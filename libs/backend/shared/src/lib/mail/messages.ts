import { inject, InjectionToken } from '../injection';

import { MAIL_TRANSPORT, type MailTransport } from './smtp';
import { templates } from './templates.generated';

export const MAIL_ORIGIN = new InjectionToken<string>('canonical mail asset origin');

const spanish = {
  verification: {
    email_verify: ['Tu código de Nive', 'Escríbelo para terminar de crear tu cuenta.'],
    email_change: ['Confirma tu nuevo correo', 'Escribe este código para cambiar el correo de tu cuenta.'],
    password_login: [
      'Tu código para entrar',
      'Alguien (seguramente tú) está entrando a Nive. Escribe este código para entrar.',
    ],
    password_reset: ['Restablece tu contraseña', 'Escribe este código para elegir una contraseña nueva.'],
    recovery: ['Recupera tu cuenta', 'Escribe este código para empezar a recuperar tu cuenta.'],
    google_login: ['Entra a Nive con Google', 'Escribe este código para terminar de entrar con Google.'],
    google_link: ['Vincula Google a Nive', 'Escribe este código para vincular Google a tu cuenta.'],
    google_reauth: ['Confirma tu identidad con Google', 'Escribe este código para confirmar que eres tú.'],
    enrollment: [
      'Confirma tu nueva forma de entrar',
      'Escribe este código para terminar de configurar tu nueva forma de entrar.',
    ],
    reauth: ['Confirma que eres tú', 'Escribe este código en Nive.'],
  },
  security: {
    email_changed: ['Cambió tu correo', 'El correo de tu cuenta de Nive cambió.'],
    password_changed: [
      'Cambió tu configuración de contraseña',
      'Se agregó, cambió o quitó la contraseña de tu cuenta de Nive.',
    ],
    google_unlinked: ['Google se desvinculó de Nive', 'Ya no puedes entrar a esta cuenta de Nive con Google.'],
    totp_enabled: [
      'App de autenticación activada',
      'Ya puedes usar códigos de tu app de autenticación para confirmar que eres tú.',
    ],
    totp_disabled: ['App de autenticación eliminada', 'Tu cuenta de Nive ya no te pedirá códigos de esa app.'],
    password_reset: ['Se restableció tu contraseña', 'La contraseña de tu cuenta de Nive se reemplazó por una nueva.'],
    recovery_authorized: [
      'Se autorizó recuperar tu cuenta',
      'Se completaron las verificaciones para recuperar el acceso a tu cuenta de Nive.',
    ],
    password_recovered: ['Cuenta recuperada con contraseña', 'Ya puedes entrar a Nive con la nueva contraseña.'],
    passkey_replaced: ['Cambiaste tu llave de acceso', 'Ya puedes entrar a Nive con tu nueva llave de acceso.'],
  },
} as const;

export type MailLocale = 'es' | 'en';
export type CodePurpose = keyof typeof spanish.verification;
export type SecurityNotice = keyof typeof spanish.security;

type MessageKind = keyof typeof spanish;
type MessageCopy = readonly [title: string, description: string];

const copy = {
  es: spanish,
  en: {
    verification: {
      email_verify: ['Your Nive code', 'Enter it to finish creating your account.'],
      email_change: ['Confirm your new email', 'Enter this code to update the email address on your Nive account.'],
      password_login: [
        'Your sign-in code',
        'Someone (hopefully you) is signing in to Nive. Use this code to finish signing in.',
      ],
      password_reset: ['Reset your password', 'Use this code to set a new password.'],
      recovery: ['Recover your account', 'Enter this code to start getting back into your Nive account.'],
      google_login: ['Sign in to Nive with Google', 'Use this code to finish signing in with Google.'],
      google_link: ['Link Google to Nive', 'Enter this code to connect your Google account to Nive.'],
      google_reauth: ['Confirm your identity with Google', 'Use this code to confirm it’s you.'],
      enrollment: ['Confirm your new sign-in method', 'Enter this code to finish adding your new sign-in method.'],
      reauth: ['Confirm it’s you', 'Enter this code in Nive.'],
    },
    security: {
      email_changed: ['Your email address changed', 'Your Nive account now uses a different email address.'],
      password_changed: [
        'Your password settings changed',
        'A password was added, updated or removed on your Nive account.',
      ],
      google_unlinked: [
        'Google was unlinked from Nive',
        'You can no longer use Google to sign in to this Nive account.',
      ],
      totp_enabled: [
        'Authenticator app added',
        'You can now use codes from your authenticator app to confirm it’s you.',
      ],
      totp_disabled: ['Authenticator app removed', 'Nive will no longer ask for codes from that app.'],
      password_reset: ['Your password was reset', 'Your Nive account now has a new password.'],
      recovery_authorized: [
        'Account recovery was approved',
        'The checks to recover access to your Nive account are complete.',
      ],
      password_recovered: ['Account recovered with a password', 'You can now sign in to Nive with your new password.'],
      passkey_replaced: ['You replaced your passkey', 'You can now sign in to Nive with your new passkey.'],
    },
  },
} satisfies Record<
  MailLocale,
  { verification: Record<CodePurpose, MessageCopy>; security: Record<SecurityNotice, MessageCopy> }
>;

const footers = {
  es: {
    verification: 'Vence en un máximo de 10 minutos. ¿No lo pediste? Puedes ignorar este correo.',
    security: '¿No fuiste tú? Recupera tu cuenta desde la página para entrar.',
  },
  en: {
    verification: 'This code is valid for up to 10 minutes. Didn’t ask for it? You can ignore this email.',
    security: 'Wasn’t you? Recover your account from the sign-in page now.',
  },
} satisfies Record<MailLocale, Record<MessageKind, string>>;

const contactEmail = 'hi@gonive.com';
const contactLead = {
  es: 'Puedes responder a este correo o escribirnos a',
  en: 'You can reply to this email or write to',
};

const escape = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

export function renderMessage(
  origin: string,
  kind: MessageKind,
  locale: MailLocale,
  [title, description]: MessageCopy,
  code = '',
) {
  const footer = footers[locale][kind];
  const fields = {
    title,
    description,
    code,
    footer,
    contact: `${contactLead[locale]} ${contactEmail}.`,
    locale,
    roleDescription: locale === 'es' ? 'correo electrónico' : 'email',
    origin: new URL(origin).origin,
  };
  const html = templates[kind].replaceAll(
    /\{\{\s*(title|description|code|footer|contact|locale|roleDescription|origin)\s*\}\}/g,
    (_match, field: keyof typeof fields) => escape(fields[field]),
  );

  return {
    subject: title,
    html,
    text: [title, description, ...(code ? [code] : []), footer, fields.contact].join('\n\n'),
  };
}

export class AuthMail {
  private readonly transport = inject<MailTransport>(MAIL_TRANSPORT, { optional: true });
  private readonly origin = inject(MAIL_ORIGIN, { optional: true });

  async code(to: string, purpose: CodePurpose, code: string, locale: MailLocale) {
    if (!this.transport || !this.origin) {
      throw new Error('mail_unavailable');
    }

    try {
      await this.transport.send({
        to,
        ...renderMessage(this.origin, 'verification', locale, copy[locale].verification[purpose], code),
      });
    } catch {
      throw new Error('mail_unavailable');
    }
  }

  async notice(to: string, notice: SecurityNotice, locale: MailLocale) {
    if (!this.transport || !this.origin) {
      throw new Error('mail_unavailable');
    }

    try {
      await this.transport.send({
        to,
        ...renderMessage(this.origin, 'security', locale, copy[locale].security[notice]),
      });
    } catch {
      throw new Error('mail_unavailable');
    }
  }
}
