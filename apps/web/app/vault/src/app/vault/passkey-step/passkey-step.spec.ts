import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';

import { VaultPasskeyStep } from './passkey-step';

async function render() {
  const lifetime = new AbortController();

  TestBed.configureTestingModule({
    providers: [provideRouter([]), { provide: Session, useValue: { cancellation: () => lifetime.signal } }],
  });

  const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
  const fixture = TestBed.createComponent(VaultPasskeyStep);

  await fixture.whenStable();

  const host: HTMLElement = fixture.nativeElement;

  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find((element) => element.textContent.trim() === label);

    expect(button).toBeDefined();
    button!.click();

    await fixture.whenStable();
  };

  return { host, click, navigate, lifetime };
}

afterEach(() => vi.restoreAllMocks());

it('continues to onboarding when the optional signup passkey is skipped or unavailable', async () => {
  const page = await render();

  expect(page.host.querySelector('h1')?.textContent).toBe('One more tap to protect your data');

  await page.click('Skip for now');

  expect(page.navigate).toHaveBeenLastCalledWith('/welcome', { replaceUrl: true });

  vi.spyOn(window, 'fetch').mockRejectedValueOnce(new Error('unavailable'));

  await page.click('Create vault passkey');

  expect(page.navigate).toHaveBeenCalledTimes(2);
});

it('does not continue a signup after the account session has ended', async () => {
  const page = await render();

  page.lifetime.abort();

  await page.click('Skip for now');

  expect(page.navigate).not.toHaveBeenCalled();
});
