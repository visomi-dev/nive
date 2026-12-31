export { createSmtp, smtpConfig, MAIL_TRANSPORT } from './lib/mail/smtp';
export type { MailMessage, MailTransport, SmtpConfig } from './lib/mail/smtp';
export { AuthMail, renderMessage, MAIL_ORIGIN } from './lib/mail/messages';
export type { CodePurpose, MailLocale, SecurityNotice } from './lib/mail/messages';
export { createInjector, inject, InjectionToken, Injector, runInInjectionContext } from './lib/injection';
export type { Provider, Type } from './lib/injection';
export {
  REALTIME_PUBLISHER,
  createMemoryRealtimeTransport,
  createRealtimePublisher,
  subscribeRealtime,
} from './lib/realtime';
export type { RealtimePublisher, RealtimeRuntime, RealtimeTransport, VaultWatchTarget } from './lib/realtime';
export { createRedisRealtimeTransport } from './lib/realtime-redis';

export {
  createPrivateObjects,
  ObjectStorageError,
  privateObjectSignatureSeconds,
  type PrivateObjects,
} from './lib/storage/private-objects';
