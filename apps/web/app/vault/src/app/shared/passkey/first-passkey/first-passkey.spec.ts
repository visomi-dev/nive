import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import type { FactorPending } from '@nive/web-angular/auth/session/models';
import { Session } from '@nive/web-angular/auth/session/session';
import { Action } from '@nive/web-angular/auth/shared/action';

import { CombinedPasskey } from '../combined-passkey';

import { FirstPasskey } from './first-passkey';

const options = {
  challengeId: 'synthetic-challenge',
  options: {
    challenge: 'AQ',
    rp: { name: 'Vault', id: 'vault.example.test' },
    user: { id: 'AQ', name: 'Synthetic', displayName: 'Synthetic' },
    pubKeyCredParams: [{ type: 'public-key' as const, alg: -7 }],
  },
};

async function setup(factor: FactorPending['factor'] = 'email') {
  const startFirst = vi.fn<CombinedPasskey['startFirst']>().mockResolvedValue({
    flowId: 'synthetic-flow',
    expiresAt: '2030-01-01T00:00:00.000Z',
    factor,
  });
  const firstOptions = vi.fn<CombinedPasskey['firstOptions']>().mockResolvedValue(options);
  const registerFirst = vi.fn<CombinedPasskey['registerFirst']>().mockResolvedValue(undefined);

  TestBed.configureTestingModule({
    providers: [provideRouter([]), { provide: Session, useValue: {} }],
  }).overrideComponent(FirstPasskey, {
    set: { providers: [Action, { provide: CombinedPasskey, useValue: { startFirst, firstOptions, registerFirst } }] },
  });

  const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
  const fixture = TestBed.createComponent(FirstPasskey);
  const host: HTMLElement = fixture.nativeElement;

  await fixture.whenStable();

  const button = (label: string) =>
    [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);

  async function click(label: string) {
    button(label)!.click();

    await fixture.whenStable();
  }

  async function verify(code: string) {
    const field = host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!;

    field.value = code;
    field.dispatchEvent(new Event('input', { bubbles: true }));

    await fixture.whenStable();

    await click('Verify');
  }

  return { host, button, click, verify, startFirst, firstOptions, registerFirst, navigate };
}

it.each([
  ['email', 'Enter the code we sent to your email.', 'email', '123456'],
  ['totp', 'Enter a code from your authenticator app.', 'totp', '123456'],
  ['totp', 'Enter a code from your authenticator app.', 'recovery_code', 'ABCDEF12'],
] as const)('accepts %s proof using %s (%s)', async (factor, instructions, kind, code) => {
  const screen = await setup(factor);

  expect(screen.host.textContent).toContain('Use a code to confirm it’s you.');
  expect(screen.startFirst).not.toHaveBeenCalled();

  await screen.click('Confirm it’s you');

  expect(screen.host.textContent).toContain(instructions);

  if (kind === 'recovery_code') {
    await screen.click('Use a backup code');

    expect(screen.host.textContent).toContain('Enter a backup code.');
  }

  await screen.verify(code);

  expect(screen.firstOptions).toHaveBeenCalledExactlyOnceWith(
    'synthetic-flow',
    { kind, code },
    expect.any(AbortSignal),
  );

  expect(screen.registerFirst).toHaveBeenCalledExactlyOnceWith(window, options, expect.any(AbortSignal));
  expect(screen.navigate).toHaveBeenCalledExactlyOnceWith('/vault/passkeys', { replaceUrl: true });
});

it('allows a new proof after the passkey prompt is cancelled', async () => {
  const screen = await setup();

  screen.registerFirst.mockRejectedValueOnce(new DOMException('Cancelled', 'NotAllowedError'));

  await screen.click('Confirm it’s you');

  await screen.verify('123456');

  expect(screen.host.querySelector('[role="alert"]')?.textContent).toContain('Passkey setup stopped. Try again.');
  expect(screen.navigate).not.toHaveBeenCalled();

  await screen.click('Confirm it’s you');

  expect(screen.startFirst).toHaveBeenCalledTimes(2);
  expect(screen.host.textContent).toContain('Enter the code we sent to your email.');
});

it('offers the passkey list when another browser has already enrolled a passkey', async () => {
  const screen = await setup();

  screen.registerFirst.mockRejectedValueOnce(
    new HttpErrorResponse({ status: 409, error: { error: 'active_passkey_exists' } }),
  );

  await screen.click('Confirm it’s you');

  await screen.verify('123456');

  expect(screen.host.querySelector('[role="alert"]')?.textContent).toContain('You already have a passkey.');
  expect(screen.host.querySelector('a[href="/vault/passkeys"]')?.textContent?.trim()).toBe('Back to passkeys');
  expect(screen.button('Confirm it’s you')).toBeUndefined();
  expect(screen.navigate).not.toHaveBeenCalled();
});
