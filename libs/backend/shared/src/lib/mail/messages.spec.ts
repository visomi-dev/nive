import { describe, expect, it, vi } from 'vitest';

import { createInjector, MAIL_TRANSPORT, MAIL_ORIGIN } from '../../index';

import { AuthMail, renderMessage, type CodePurpose, type SecurityNotice } from './messages';

describe('shared authentication mail', () => {
  it('does not send a broken branded message when its canonical origin is missing', async () => {
    const send = vi.fn();
    const mail = createInjector([
      AuthMail,
      { provide: MAIL_TRANSPORT, useValue: { send, close: vi.fn() } },
    ]).get<AuthMail>(AuthMail);

    await expect(mail.code('synthetic@example.test', 'recovery', '123456')).rejects.toThrow('mail_unavailable');

    await expect(mail.notice('synthetic@example.test', 'password_changed')).rejects.toThrow('mail_unavailable');

    expect(send).not.toHaveBeenCalled();
  });

  it('escapes dynamic email values and sanitizes transport failures', async () => {
    const message = renderMessage(
      'https://app.example.test',
      'verification',
      '<script>',
      '"quoted" & \'single\'',
      '123456',
    );

    expect(message.html).not.toContain('<script>');
    expect(message.html).toContain('&lt;script&gt;');
    expect(message.text).toContain('123456');
    expect(message.html).toContain('https://app.example.test/static/brand/email/v2/nive.png');
    expect(message.html).toContain('alt="Nive"');
    expect(message.html).not.toContain('{{');
    expect(message.text).not.toContain('/static/');
    const security = renderMessage('https://app.example.test', 'security', 'Security', 'A setting changed.');

    expect(security.text).toContain('recover your account');

    await expect(
      createInjector([AuthMail]).get<AuthMail>(AuthMail).code('synthetic@example.test', 'recovery', '123456'),
    ).rejects.toThrow('mail_unavailable');

    await expect(
      createInjector([AuthMail]).get<AuthMail>(AuthMail).notice('synthetic@example.test', 'password_changed'),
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

    await expect(mail.code('synthetic@example.test', 'recovery', '123456')).rejects.toThrow('mail_unavailable');

    await expect(mail.notice('synthetic@example.test', 'password_changed')).rejects.toThrow('mail_unavailable');
  });
  it('renders and delivers each supported code and security notice through the injected transport', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const mail = createInjector([
      AuthMail,
      { provide: MAIL_ORIGIN, useValue: 'https://app.example.test' },
      { provide: MAIL_TRANSPORT, useValue: { send, close: vi.fn() } },
    ]).get<AuthMail>(AuthMail);
    const purposes: CodePurpose[] = [
      'email_verify',
      'email_change',
      'password_login',
      'password_reset',
      'recovery',
      'google_login',
      'google_link',
      'google_reauth',
      'enrollment',
      'reauth',
    ];
    const notices: SecurityNotice[] = [
      'email_changed',
      'password_changed',
      'google_unlinked',
      'totp_enabled',
      'totp_disabled',
      'password_reset',
      'recovery_authorized',
      'password_recovered',
      'passkey_recovered',
    ];

    expect(send).not.toHaveBeenCalled();
    for (const purpose of purposes) {
      await mail.code('synthetic@example.test', purpose, '123456');
    }
    for (const notice of notices) {
      await mail.notice('synthetic@example.test', notice);
    }
    expect(send).toHaveBeenCalledTimes(purposes.length + notices.length);

    for (const [{ html, text }] of send.mock.calls.slice(0, purposes.length)) {
      expect(html).toContain('class="verification-code"');
      expect(html).toContain('background-color:#176448');
      expect(html).toContain('letter-spacing:6px');
      expect(html).toContain('@media (prefers-color-scheme: dark)');
      expect(html).toContain('This code expires in 10 minutes. Ignore this email if you didn’t request it.');
      expect(text).toContain(
        '\n\n123456\n\nThis code expires in 10 minutes. Ignore this email if you didn’t request it.',
      );
    }

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'synthetic@example.test',
        subject: 'Verify your email',
        text: expect.stringContaining('123456'),
        html: expect.stringContaining('123456'),
      }),
    );
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: 'Account security update',
        text: expect.stringContaining('Your password settings changed.'),
      }),
    );
  });
});
