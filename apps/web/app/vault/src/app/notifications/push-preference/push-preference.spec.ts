import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import type { PushSupport } from '../browser-push';
import { PushPreferences } from '../push-preferences';

import { PushPreference } from './push-preference';

const closePreferences = () => undefined;
const openPreferences = () => closePreferences;

function setup() {
  const push = {
    visible: signal(true),
    support: signal<PushSupport>('available'),
    permission: signal<NotificationPermission>('default'),
    ready: signal(true),
    busy: signal(false),
    on: signal(false),
    handheld: signal(false),
    paymentReminders: signal(false),
    error: signal(false),
    confirmed: signal(false),
    toggle: vi.fn(),
    sendTest: vi.fn(),
    open: openPreferences,
  };

  TestBed.configureTestingModule({ providers: [{ provide: PushPreferences, useValue: push }] });

  const fixture = TestBed.createComponent(PushPreference);
  const host = fixture.nativeElement as HTMLElement;

  fixture.detectChanges();

  return { push, fixture, host, toggle: () => host.querySelector<HTMLInputElement>('[role=switch]') };
}

it('renders a labelled native switch, announces updates and offers a test after enabling', () => {
  const { push, fixture, host, toggle } = setup();

  expect(toggle()?.labels?.[0]?.textContent).toContain('Notifications on this device');
  expect(toggle()?.getAttribute('aria-describedby')).toBe('push-preference-help');
  toggle()?.click();
  expect(push.toggle).toHaveBeenCalledWith(true);

  push.on.set(true);
  push.busy.set(true);
  fixture.detectChanges();
  expect(toggle()?.checked).toBe(true);
  expect(toggle()?.defaultChecked).toBe(true);
  expect(toggle()?.getAttribute('aria-busy')).toBe('true');
  expect(host.querySelector('[role=status]')?.textContent).toContain('Updating notifications');

  push.busy.set(false);
  push.error.set(true);
  fixture.detectChanges();
  host.querySelector('button')?.click();
  expect(push.sendTest).toHaveBeenCalledOnce();
  expect(host.querySelector('[role=status]')?.textContent).toContain('Try again.');
});

it('hides unknown status and switches guidance for denied and unsupported browsers', () => {
  const { push, fixture, host, toggle } = setup();

  push.permission.set('denied');
  push.handheld.set(true);
  fixture.detectChanges();
  expect(toggle()?.disabled).toBe(true);
  expect(host.textContent).toContain('Turn them on in your phone settings');

  push.support.set('install');
  fixture.detectChanges();
  expect(toggle()).toBeNull();
  expect(host.querySelectorAll('ol li')).toHaveLength(3);

  push.support.set('unsupported');
  fixture.detectChanges();
  expect(host.textContent).toContain('This browser doesn’t support notifications from Nive.');

  push.visible.set(false);
  fixture.detectChanges();
  expect(host.querySelector('.workspace-row')).toBeNull();
});

it('describes payment reminders when the API enables them and shows browser guidance when permission is denied', () => {
  const { push, fixture, host } = setup();
  const help = host.querySelector('#push-preference-help');

  expect(help?.textContent).toContain('Try Nive notifications on this device.');

  push.paymentReminders.set(true);
  fixture.detectChanges();

  expect(help?.textContent).toContain('Get payment reminders on this device');
  expect(help?.textContent).toContain('They don’t show amounts or accounts.');

  push.permission.set('denied');
  fixture.detectChanges();

  expect(help?.textContent).toContain('Your browser blocked Nive notifications.');
});
