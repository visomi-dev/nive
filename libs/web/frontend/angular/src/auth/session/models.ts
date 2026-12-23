export type Access = 'anonymous' | 'unverified' | 'full' | 'recovery' | 'enrollment';
export type Method = 'passkey' | 'password' | 'google' | 'recovery' | 'device' | 'local-agent';
export type SessionSnapshot = {
  authenticated: boolean;
  user: { id: string; email: string | null; emailVerified: boolean; role?: 'admin' } | null;
  access: Access;
  method: Method | null;
  nextStep: 'verify_email' | 'add_email' | 'enroll_method' | null;
};
export type SessionView = SessionSnapshot & { csrfToken: string };
export type SessionStatus = 'loading' | 'ready' | 'unavailable' | 'offline' | 'no-connection';
export type AuthRenderContext = { available: boolean; session: SessionSnapshot | null };
export type Pending = { flowId: string; expiresAt: string };
export type Factor = { kind: 'email' | 'totp' | 'recovery_code'; code: string };
export type FactorPending = Pending & { factor: 'email' | 'totp' };
export type Providers = {
  passkey: boolean;
  singlePasskeySignup?: true;
  combinedPasskeySignIn?: true;
  password: boolean;
  google: { enabled: boolean; clientId: string | null };
  totp: boolean;
};
export type Notified = { notificationSent?: boolean };
export type SessionResult = SessionView & Notified;

export function isSession(value: unknown): value is SessionView {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const session = value as Partial<SessionView>;

  if (
    typeof session.csrfToken !== 'string' ||
    !session.csrfToken ||
    typeof session.authenticated !== 'boolean' ||
    !['anonymous', 'unverified', 'full', 'recovery', 'enrollment'].includes(session.access ?? '')
  ) {
    return false;
  }

  if (session.user === null) {
    return validAnonymousSession(session);
  }

  if (
    !validSessionUser(session.user) ||
    !session.authenticated ||
    !['passkey', 'password', 'google', 'recovery', 'device', 'local-agent'].includes(session.method ?? '')
  ) {
    return false;
  }

  return validAuthenticatedSession(session, session.user);
}

function validAuthenticatedSession(session: Partial<SessionView>, user: NonNullable<SessionView['user']>): boolean {
  switch (session.access) {
    case 'full':
      return user.emailVerified && session.nextStep === null;
    case 'unverified':
      return session.nextStep === 'add_email' || session.nextStep === 'verify_email';
    case 'recovery':
    case 'enrollment':
      return session.nextStep === 'enroll_method';
    default:
      return false;
  }
}

function validSessionUser(user: SessionView['user'] | undefined): user is NonNullable<SessionView['user']> {
  return Boolean(
    user &&
    typeof user.id === 'string' &&
    typeof user.emailVerified === 'boolean' &&
    (user.role === undefined || user.role === 'admin') &&
    (user.email === null || typeof user.email === 'string'),
  );
}

function validAnonymousSession(session: Partial<SessionView>): boolean {
  return (
    session.access === 'anonymous' && !session.authenticated && session.method === null && session.nextStep === null
  );
}
