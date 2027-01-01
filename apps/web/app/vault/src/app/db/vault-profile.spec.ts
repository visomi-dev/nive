import { createEnvironmentInjector, EnvironmentInjector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Session } from '@nive/web-angular/auth/session/session';
import { vaultPolicy, legacyVaultProduct } from '@visomi-stack/shared-db';

import { DatabaseHttp } from '../shared/db/http';

import { VaultProfile } from './vault-profile';

it('shares a verified policy across route scopes and fetches again for a new session', async () => {
  const initialSession = new AbortController();
  const cancellation = signal(initialSession.signal);
  const response = { policy: vaultPolicy(legacyVaultProduct), origin: location.origin, rpId: location.hostname };
  const vault = vi.fn().mockResolvedValue(response);

  TestBed.configureTestingModule({
    providers: [
      { provide: DatabaseHttp, useValue: { vault } },
      { provide: Session, useValue: { cancellation, full: () => true } },
    ],
  });
  const parent = TestBed.inject(EnvironmentInjector);
  const welcome = createEnvironmentInjector([VaultProfile], parent);
  const home = createEnvironmentInjector([VaultProfile], parent);

  try {
    const profile = welcome.get(VaultProfile);

    await Promise.all([profile.hydrate(), profile.load()]);

    profile.reset();

    const resumed = await home.get(VaultProfile).hydrate();

    expect(resumed).toEqual(response);
    expect(vault).toHaveBeenCalledTimes(1);

    initialSession.abort();
    cancellation.set(new AbortController().signal);

    const next = await home.get(VaultProfile).hydrate();

    expect(next).toEqual(response);
    expect(vault).toHaveBeenCalledTimes(2);
  } finally {
    welcome.destroy();
    home.destroy();
  }
});
