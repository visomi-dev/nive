import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthShell } from '@nive/web-angular/auth/shared/auth-shell/auth-shell';
import { captureChangeFragment } from '@nive/web-angular/auth/shared/change-proof/fragment';
import { DocumentNavigation } from '@nive/web-angular/shared/document-navigation';
import { Navigation } from '@nive/web-angular/shared/navigation';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';

import { ConfirmChange } from './confirm-change';
import { VaultChangeProof } from './passkey-confirmation';

const vaultPath = '/en/vault/change-proof';
const returnTo = 'https://app.example.test/en/security/password';
const launchRef = 'launch-reference';
const launch = { operationId: 'operation', action: 'add-password', returnTo };
const options = { operationId: launch.operationId, challengeId: 'challenge', options: { challenge: 'AQ' } };
const completion = { returnTo: `${returnTo}#completion` };

function setup({
  navigation = 'navigate',
  fragment = launchRef,
  assert = vi.fn<VaultChangeProof['assert']>().mockResolvedValue(completion),
}: {
  navigation?: NavigationTimingType;
  fragment?: string;
  assert?: ReturnType<typeof vi.fn<VaultChangeProof['assert']>>;
} = {}) {
  window.history.replaceState({}, '', fragment ? `${vaultPath}#${fragment}` : vaultPath);
  captureChangeFragment(window);
  vi.spyOn(window.performance, 'getEntriesByType').mockReturnValue([
    { type: navigation } as PerformanceNavigationTiming,
  ]);

  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');

  const start = vi.fn();
  const proof = {
    launch: vi.fn().mockResolvedValue(launch),
    options: vi.fn<VaultChangeProof['options']>().mockResolvedValue(options),
    assert,
  };

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: DocumentNavigation, useValue: { start, pending: signal(false) } },
      { provide: Navigation, useValue: { headingFocus: signal(null) } },
      { provide: SurfaceLinks, useValue: { href: (_surface: string, path: string) => path } },
      { provide: Session, useValue: {} },
    ],
  })
    .overrideComponent(AuthShell, { set: { imports: [], template: '<ng-content />' } })
    .overrideComponent(ConfirmChange, {
      set: { providers: [Action, { provide: VaultChangeProof, useValue: proof }] },
    });

  const fixture = TestBed.createComponent(ConfirmChange);
  const host: HTMLElement = fixture.nativeElement;
  const button = () =>
    [...host.querySelectorAll('button')].find((control) => control.textContent.trim() === 'Confirm with a passkey');
  const ready = () =>
    vi.waitFor(async () => {
      fixture.detectChanges();

      await fixture.whenStable();

      expect(fixture.debugElement.injector.get(Action).busy()).toBe(false);
    });
  const error = () => host.querySelector('[role="alert"]')?.textContent?.trim();

  return { button, error, host, proof, ready, start };
}

const originalUrl = window.location.href;
const originalState = window.history.state;

afterEach(() => {
  TestBed.resetTestingModule();
  vi.restoreAllMocks();
  window.history.replaceState(originalState, '', originalUrl);
});

it('asks once after showing the validated action and returns without a click', async () => {
  const { host, proof, ready, start } = setup();

  proof.options.mockImplementation(async () => {
    expect(host.textContent).toContain('Add a password');

    return options;
  });

  await ready();

  expect(proof.options).toHaveBeenCalledExactlyOnceWith({ launchRef });
  expect(start).toHaveBeenCalledExactlyOnceWith(completion.returnTo, { replace: true });
});

it('leaves the manual button ready after an automatic refusal and retries with the bound operation', async () => {
  const refused = new DOMException('Synthetic refusal', 'NotAllowedError');
  const assert = vi.fn<VaultChangeProof['assert']>().mockRejectedValueOnce(refused).mockResolvedValue(completion);
  const { button, error, proof, ready, start } = setup({ assert });

  await ready();

  expect(error()).toBeUndefined();
  expect(button()?.disabled).toBe(false);
  expect(proof.options).toHaveBeenCalledTimes(1);

  button()!.click();

  await ready();

  expect(proof.options).toHaveBeenNthCalledWith(2, { operationId: launch.operationId });
  expect(start).toHaveBeenCalledExactlyOnceWith(completion.returnTo, { replace: true });
});

it('allows another manual try after cancelling and removes the button when the operation ends', async () => {
  const assert = vi
    .fn<VaultChangeProof['assert']>()
    .mockRejectedValue(new DOMException('Cancelled', 'NotAllowedError'));
  const { button, error, host, proof, ready } = setup({ navigation: 'back_forward', assert });

  await ready();

  expect(proof.options).not.toHaveBeenCalled();

  button()!.click();

  await ready();

  expect(error()).toContain('Try again');
  expect(button()?.disabled).toBe(false);

  proof.options.mockRejectedValueOnce(
    new HttpErrorResponse({ status: 400, error: { error: 'change_proof_required' } }),
  );

  button()!.click();

  await ready();

  expect(error()).toContain('Confirmation expired');
  expect(button()).toBeUndefined();
  expect(host.textContent).toContain('Go back');
});

it('does not ask again after reloading the cleaned URL', async () => {
  const { button, error, proof, ready } = setup({ navigation: 'reload', fragment: '' });

  await ready();

  expect(proof.launch).not.toHaveBeenCalled();
  expect(proof.options).not.toHaveBeenCalled();
  expect(error()).toContain('Confirmation expired');
  expect(button()).toBeUndefined();
});
