import { AuthMail, inject, type MailLocale, type SecurityNotice } from '@visomi-stack/backend-shared';

export class SecurityNotifications {
  private readonly mail = inject(AuthMail);

  async notify(email: string | null, notice: SecurityNotice, locale: MailLocale) {
    if (!email) {
      return false;
    }

    try {
      await this.mail.notice(email, notice, locale);

      return true;
    } catch {
      return false;
    }
  }
}
