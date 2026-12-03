import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute } from '@angular/router';

import { ExampleWorkspace } from '../../example-workspace';

import { VaultExample } from './vault-example';
import { VaultExampleNavigation } from './vault-example-navigation';

it('routes a verified local vault to unlock when the backup service is unavailable', async () => {
  const target = { tenantId: 'tenant', scopeId: 'scope', objectId: 'note' };
  const switchView = vi.fn();
  const enrolled = signal(false);

  TestBed.configureTestingModule({
    providers: [
      { provide: ActivatedRoute, useValue: { firstChild: null } },
      { provide: VaultExampleNavigation, useValue: { switchView } },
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
  }).overrideComponent(VaultExample, { set: { providers: [], template: '' } });

  const fixture = TestBed.createComponent(VaultExample);

  await fixture.whenStable();

  expect(switchView).not.toHaveBeenCalled();
  enrolled.set(true);

  await fixture.whenStable();

  expect(switchView).toHaveBeenCalledExactlyOnceWith(true, target);
});
