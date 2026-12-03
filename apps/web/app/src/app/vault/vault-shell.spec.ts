import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute } from '@angular/router';

import { ExampleWorkspace } from '../db/example-workspace';

import { VaultShell } from './vault-shell';
import { VaultNavigation } from './vault-navigation';

it('routes a verified local vault to unlock when the backup service is unavailable', async () => {
  const target = { tenantId: 'tenant', scopeId: 'scope', objectId: 'note' };
  const switchView = vi.fn();
  const enrolled = signal(false);

  TestBed.configureTestingModule({
    providers: [
      { provide: ActivatedRoute, useValue: { firstChild: null } },
      { provide: VaultNavigation, useValue: { switchView } },
      {
        provide: ExampleWorkspace,
        useValue: {
          canUnlockPin: () => false,
          busy: () => false,
          bindingLoaded: () => true,
          enrolled,
          hasBinding: enrolled,
          vaultReady: () => false,
          target: () => target,
        },
      },
    ],
  }).overrideComponent(VaultShell, { set: { providers: [], template: '' } });

  const fixture = TestBed.createComponent(VaultShell);

  await fixture.whenStable();

  expect(switchView).not.toHaveBeenCalled();
  enrolled.set(true);

  await fixture.whenStable();

  expect(switchView).toHaveBeenCalledExactlyOnceWith(true, target);
});
