import { InjectionToken } from '@angular/core';

export type SessionNotices = {
  connectSession: (refresh: () => void) => () => void;
};

export const SESSION_NOTICES = new InjectionToken<SessionNotices>('Browser session notices');
