import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';

import { ExampleVaultPairingNotices } from '../../../db/example-vault-pairing-notices';
import { VaultSyncStatus } from '../vault-sync-status';

import { VaultSyncIndicator } from './vault-sync-indicator';

function setup() {
  const pending = signal<unknown[]>([]);
  const sessionStatus = signal('ready');

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: Session, useValue: { status: sessionStatus, full: () => true } },
      { provide: ExampleVaultPairingNotices, useValue: { pending } },
    ],
  });

  const fixture = TestBed.createComponent(VaultSyncIndicator);
  const host: HTMLElement = fixture.nativeElement;
  const sync = TestBed.inject(VaultSyncStatus);
  const banner = () => host.querySelector('[appUI="alert"]');
  const announcement = () => host.querySelector('[data-sync-status]')?.textContent?.trim();

  return { fixture, sync, banner, announcement, pending, sessionStatus };
}

it('announces syncing and success while keeping the banner visually hidden', () => {
  const { fixture, sync, banner, announcement } = setup();

  for (const [phase, message] of [
    ['syncing', 'Syncing your data…'],
    ['synced', 'Your data is synced'],
  ] as const) {
    sync.show(phase);
    fixture.detectChanges();

    expect(banner()?.classList.contains('sr-only')).toBe(true);
    expect(announcement()).toBe(message);
  }
});

it('shows the automatic retry announcement during the wait and clears it after', async () => {
  const { fixture, sync, banner, announcement } = setup();
  let resume!: () => void;

  sync.show('syncing');

  const wait = sync.duringLimitWait(() => new Promise<void>((resolve) => (resume = resolve)));

  fixture.detectChanges();

  expect(banner()?.classList.contains('sr-only')).toBe(false);
  expect(announcement()).toBe('Syncing will continue in a moment.');

  resume();

  await wait;

  fixture.detectChanges();

  expect(banner()?.classList.contains('sr-only')).toBe(true);
  expect(announcement()).toBe('Syncing your data…');
});

it('shows waiting and failure without moving the page during an active upload', () => {
  const { fixture, sync, banner, announcement } = setup();
  const retry = vi.fn();

  sync.setPending(true);
  fixture.detectChanges();

  expect(banner()?.classList.contains('sr-only')).toBe(false);
  expect(announcement()).toBe('Waiting for backup');

  sync.show('syncing');
  fixture.detectChanges();

  expect(banner()?.classList.contains('sr-only')).toBe(true);
  expect(announcement()).toBe('Syncing your data…');

  sync.show('retry', retry);
  fixture.detectChanges();

  expect(banner()?.classList.contains('sr-only')).toBe(false);
  expect(announcement()).toBe('We couldn’t sync your data');

  banner()?.querySelector('button')?.click();

  expect(retry).toHaveBeenCalledOnce();
});

it('shows the Home notice and resumes the sync announcement when Home clears it', () => {
  const { fixture, sync, banner, announcement } = setup();

  sync.setWriting(true);
  fixture.componentRef.setInput('notice', 'Keep your 12 words.');
  fixture.detectChanges();

  expect(banner()?.classList.contains('sr-only')).toBe(false);
  expect(announcement()).toBe('Keep your 12 words.');

  fixture.componentRef.setInput('notice', '');
  fixture.detectChanges();

  expect(banner()?.classList.contains('sr-only')).toBe(true);
  expect(announcement()).toBe('Syncing your data…');
});

it('keeps the Household banner out of the page while a write is active', () => {
  const { fixture, sync, banner, announcement } = setup();
  const retry = vi.fn();

  fixture.componentRef.setInput('household', true);
  sync.setPending(true);
  fixture.detectChanges();

  expect(banner()?.classList.contains('sr-only')).toBe(false);
  expect(announcement()).toBe('Waiting for the household backup.');

  sync.show('retry', retry);
  fixture.detectChanges();

  expect(announcement()).toBe('Waiting for the household backup.');

  banner()?.querySelector('button')?.click();

  expect(retry).toHaveBeenCalledOnce();

  sync.setWriting(true);
  fixture.detectChanges();

  expect(banner()?.classList.contains('sr-only')).toBe(true);
  expect(announcement()).toBe('Syncing your data…');
});

it('keeps pairing approval and offline sign-in reachable in one banner', () => {
  const { fixture, banner, pending, sessionStatus } = setup();

  sessionStatus.set('offline');
  pending.set([{ tenantId: 'tenant', scopeId: 'scope', objectId: 'object', requestId: 'request' }]);
  fixture.detectChanges();

  expect(banner()?.classList.contains('sr-only')).toBe(false);
  expect(banner()?.textContent).toContain('We’ll check your sign-in when you reconnect.');
  expect(banner()?.textContent).toContain('A device is waiting to link to your vault.');
  expect(banner()?.querySelector('a')?.getAttribute('href')).toContain('requestId=request');
});
