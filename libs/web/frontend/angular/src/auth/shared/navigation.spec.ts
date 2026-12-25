import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';

import { type SessionSnapshot } from '../session/models';
import { Session } from '../session/session';

import { AuthNavigation } from './navigation';

const account = { id: 'synthetic', email: 'synthetic@example.test', emailVerified: true };
const verified: SessionSnapshot = {
  access: 'full',
  authenticated: true,
  method: 'passkey',
  nextStep: null,
  user: account,
};

it.each([
  { label: 'verified account passkey signup', welcome: account.id, target: '/vault/onboarding' },
  { label: 'verified password signup', method: 'password', welcome: account.id, target: '/welcome' },
  { label: 'passkey sign-in', chained: true, target: '/vault?open=personal' },
  { label: 'passkey sign-in from the vault', chained: true, returnTo: '/vault', target: '/vault?open=personal' },
  {
    label: 'legacy backup link from a document redirect',
    returnTo: '/vault',
    fragment: 'vault-backup',
    target: '/vault/words',
  },
  { label: 'explicit menu return', chained: true, returnTo: '/menu/security', target: '/menu/security' },
  { label: 'explicit account return', chained: true, returnTo: '/security', target: '/security' },
  { label: 'account page return', returnTo: '/account', target: '/account' },
  { label: 'default sign-in', target: '/home' },
  { label: 'default password sign-in', method: 'password', target: '/home' },
  { label: 'default Google sign-in', method: 'google', target: '/home' },
  { label: 'unverified session', access: 'unverified', chained: true, target: '/auth/verify-email' },
] as const)('routes $label', async (entry) => {
  const snapshot = {
    ...verified,
    ...('access' in entry && { access: entry.access }),
    ...('method' in entry && { method: entry.method }),
  };

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: Session,
        useValue: { snapshot: () => snapshot, full: () => snapshot.access === 'full', user: () => account },
      },
    ],
  });

  const router = TestBed.inject(Router);

  if (entry.returnTo) {
    vi.spyOn(router, 'url', 'get').mockReturnValue(
      `/auth/sign-in?${new URLSearchParams({ returnTo: entry.returnTo })}${'fragment' in entry ? `#${entry.fragment}` : ''}`,
    );
  }

  const navigate = vi.spyOn(router, 'navigateByUrl').mockResolvedValue(true);

  await TestBed.inject(AuthNavigation).complete(
    undefined,
    'welcome' in entry ? entry.welcome : undefined,
    'chained' in entry,
  );

  expect(navigate).toHaveBeenCalledExactlyOnceWith(entry.target, { replaceUrl: 'welcome' in entry });
});
