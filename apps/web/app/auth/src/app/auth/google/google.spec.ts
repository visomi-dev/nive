import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Google } from '@nive/web-angular/auth/google/google';
import { GoogleButton } from '@nive/web-angular/auth/google/google-button/google-button';
import { Session } from '@nive/web-angular/auth/session/session';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';

const authorizationUrl = 'https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=synthetic';

it('starts the authorization code flow with the supplied change proof and opens Google in the same tab', async () => {
  const request = vi.fn().mockResolvedValue({ authorizationUrl });
  const assign = vi.fn();
  const proof = { operationId: 'synthetic-operation', verifier: 'synthetic-verifier' };

  TestBed.configureTestingModule({
    providers: [
      Google,
      { provide: AuthHttp, useValue: { request } },
      { provide: DOCUMENT, useValue: { defaultView: { location: { assign } } } },
    ],
  });

  await TestBed.inject(Google).redirect('link', '/security/google', 'sign-in', proof);

  expect(request).toHaveBeenCalledExactlyOnceWith('POST', '/google/start', {
    intent: 'link',
    entry: 'sign-in',
    returnTo: '/security/google',
    proof,
  });

  expect(assign).toHaveBeenCalledExactlyOnceWith(authorizationUrl);
});

it('rejects any provider reply outside the Google authorization endpoint', async () => {
  const assign = vi.fn();
  const request = vi.fn().mockResolvedValue({ authorizationUrl: 'https://accounts.google.com.example.test/auth' });

  TestBed.configureTestingModule({
    providers: [
      Google,
      { provide: AuthHttp, useValue: { request } },
      { provide: DOCUMENT, useValue: { defaultView: { location: { assign } } } },
    ],
  });

  await expect(TestBed.inject(Google).redirect('login', null, 'sign-up')).rejects.toThrow('google_unavailable');

  expect(assign).not.toHaveBeenCalled();
});

it('starts only on activation and restores the button and error feedback after a failed start', async () => {
  let fail!: (error: Error) => void;
  const pending = new Promise<never>((_, reject) => (fail = reject));
  const redirect = vi.fn(() => pending);

  TestBed.configureTestingModule({
    providers: [provideRouter([]), { provide: Session, useValue: {} }],
  }).overrideComponent(GoogleButton, {
    remove: { providers: [Google, AuthHttp] },
    add: { providers: [{ provide: Google, useValue: { redirect } }] },
  });

  const fixture = TestBed.createComponent(GoogleButton);

  fixture.componentRef.setInput('entry', 'sign-up');

  await fixture.whenStable();

  const host = fixture.nativeElement as HTMLElement;
  const button = host.querySelector('button')!;

  expect(redirect).not.toHaveBeenCalled();
  expect(host.querySelector('script, iframe')).toBeNull();
  button.click();
  button.click();

  await vi.waitFor(() => expect(button.getAttribute('aria-busy')).toBe('true'));

  expect(redirect).toHaveBeenCalledExactlyOnceWith('login', null, 'sign-up', undefined, false);
  fail(new HttpErrorResponse({ status: 400, error: { error: 'verification_failed' } }));

  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).not.toBeNull());

  expect(button.disabled).toBe(false);
});
