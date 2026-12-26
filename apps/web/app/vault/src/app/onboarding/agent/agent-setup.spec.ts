import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';

import { ExampleVaultPairingNotices } from '../../db/example-vault-pairing-notices';
import { VaultProfile } from '../../db/vault-profile';
import { VaultWorkspace } from '../../db/vault-workspace';
import { VaultWorkspaces } from '../../db/vault-workspaces';

import { AgentEnrollment } from './agent-enrollment';
import { AgentSetup } from './agent-setup';

it.each(['short', 'long', 'failure'] as const)('handles a %s assistant setup check', async (outcome) => {
  let resolve!: (value: boolean) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<boolean>((success, failure) => {
    resolve = success;
    reject = failure;
  });
  const signedIn = vi.fn().mockReturnValue(promise);
  const session = new AbortController();

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: Session, useValue: { cancellation: () => session.signal } },
      { provide: VaultProfile, useValue: { current: () => null } },
      { provide: VaultWorkspaces, useValue: {} },
      { provide: ExampleVaultPairingNotices, useValue: {} },
      {
        provide: VaultWorkspace,
        useValue: {
          bindingLoaded: () => true,
          target: () => null,
          hasBinding: () => false,
          busy: () => false,
          detectPersonal: async () => undefined,
        },
      },
    ],
  }).overrideComponent(AgentSetup, {
    set: { providers: [{ provide: AgentEnrollment, useValue: { signedIn } }] },
  });

  document.documentElement.style.setProperty('--ui-loading-delay-ms', '2200');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  try {
    const fixture = TestBed.createComponent(AgentSetup);

    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;

    await vi.advanceTimersByTimeAsync(outcome === 'long' ? 2199 : 100);

    fixture.detectChanges();

    expect(signedIn).toHaveBeenCalled();
    expect(host.querySelector('h1')?.textContent).toContain('Connect your AI assistant');
    expect(host.querySelector('[data-loading-skeleton]')).toBeNull();

    if (outcome === 'long') {
      await vi.advanceTimersByTimeAsync(1);

      fixture.detectChanges();
      expect(host.querySelector('[data-loading-skeleton]')).toBeTruthy();
    }

    if (outcome === 'failure') {
      reject(new Error('synthetic setup failure'));
    } else {
      resolve(false);
    }

    await vi.advanceTimersByTimeAsync(0);

    fixture.detectChanges();
    expect(host.querySelector('app-loading-skeleton')).toBeNull();

    if (outcome === 'failure') {
      expect(host.querySelector('[role=alert]')?.textContent).toContain('Check your connection and try again.');
      expect(host.querySelector('button')?.textContent).toContain('Check progress');
    } else {
      expect(host.textContent).toContain('Get a pairing code');
    }
  } finally {
    vi.useRealTimers();
    document.documentElement.style.removeProperty('--ui-loading-delay-ms');
  }
});
