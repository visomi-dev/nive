import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Session } from '@nive/web-angular/auth/session/session';

import { type VaultTarget } from '../../../db/vault-contracts';
import { VaultSpaceNotices } from '../../../db/vault-space-notices';
import { VaultWorkspace } from '../../../db/vault-workspace';
import { VaultSyncStatus } from '../vault-sync-status';

import { VaultSpaceNotice } from './space-notice';

const personal = {
  tenantId: 'personal',
  scopeId: 'personal',
  product: 'nive',
  objectId: 'ledger',
} satisfies VaultTarget;
const household = { ...personal, tenantId: 'household', scopeId: 'household' } satisfies VaultTarget;
const usage = (usedBytes: number) => ({ usedBytes, limitBytes: 1000, historyCleanupEnabled: false });

function setup() {
  const cancellation = signal(new AbortController().signal);
  const target = signal<VaultTarget>(personal);
  const online = signal(true);
  const vaultReady = signal(true);
  const read = vi.fn().mockResolvedValue(usage(840));
  const workspace = {
    target,
    vaultReady,
    privateResource: { membership: () => ({}) },
    checkSpaceUsage: (value: VaultTarget) => notices.check(value, read),
  };

  TestBed.configureTestingModule({
    imports: [VaultSpaceNotice],
    providers: [
      { provide: VaultWorkspace, useValue: workspace },
      { provide: VaultSyncStatus, useValue: { networkOnline: online } },
      { provide: Session, useValue: { cancellation } },
    ],
  });

  const notices = TestBed.inject(VaultSpaceNotices);
  const fixture = TestBed.createComponent(VaultSpaceNotice);
  const host = fixture.nativeElement as HTMLElement;
  const text = () => host.querySelector('[role=status]')?.textContent?.trim();
  const render = async () => {
    fixture.detectChanges();

    await fixture.whenStable();

    fixture.detectChanges();
  };

  return { cancellation, target, online, vaultReady, read, workspace, text, render, host };
}

it.each([
  [usage(799), ''],
  [usage(800), '80%'],
  [usage(840), '84%'],
  [usage(999), '99%'],
  [usage(1000), '100%'],
  [{ enabled: false }, ''],
  [undefined, ''],
])('quietly renders usage %o as %s', async (value, expected) => {
  const { text, render, read } = setup();

  read.mockResolvedValue(value);

  await render();

  expect(text()).toEqual(expected ? expect.stringContaining(expected) : '');
  expect(read).toHaveBeenCalledOnce();
});

it('checks only after unlock and while online, and hides the existing result offline', async () => {
  const app = setup();

  app.vaultReady.set(false);

  await app.render();

  app.online.set(false);
  app.vaultReady.set(true);

  await app.render();

  expect(app.read).not.toHaveBeenCalled();

  app.online.set(true);

  await app.render();

  expect(app.text()).toContain('84%');
  app.online.set(false);

  await app.render();

  expect(app.text()).toBe('');
});

it('dismisses per space until the next session and leaves an empty live region', async () => {
  const app = setup();

  await app.render();

  app.host.querySelector('button')?.click();

  await app.render();

  expect(app.text()).toBe('');

  app.target.set(household);

  await app.render();

  expect(app.text()).toContain('84%');
  app.target.set(personal);

  await app.render();

  expect(app.text()).toBe('');
  expect(app.read).toHaveBeenCalledTimes(2);

  app.cancellation.set(new AbortController().signal);

  await app.render();

  expect(app.text()).toContain('84%');
});

it('refreshes after a confirmed write subject to the throttle and clears a stale warning on failure', async () => {
  const app = setup();
  const clock = vi.spyOn(Date, 'now');

  try {
    const now = Date.now();

    clock.mockReturnValue(now);

    await app.render();

    await app.workspace.checkSpaceUsage(personal);

    expect(app.read).toHaveBeenCalledOnce();

    clock.mockReturnValue(now + 180_000);

    await app.render();

    expect(app.read).toHaveBeenCalledOnce();

    app.read.mockRejectedValue(new Error('network failed'));

    await app.workspace.checkSpaceUsage(personal);

    await app.render();

    expect(app.text()).toBe('');
    expect(app.read).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});
