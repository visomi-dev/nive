import { Component, ViewContainerRef, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DefaultUrlSerializer, NavigationStart, Router } from '@angular/router';
import { Subject } from 'rxjs';

import { HomeOpening } from './home-opening';

@Component({ template: '' })
class HomeOpeningFixture {
  readonly container = inject(ViewContainerRef);
}

beforeEach(() => {
  document.documentElement.style.setProperty('--ui-loading-delay-ms', '2200');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
});

afterEach(() => {
  TestBed.resetTestingModule();
  vi.useRealTimers();
  document.documentElement.style.removeProperty('--ui-loading-delay-ms');
});

function setup() {
  const events = new Subject<NavigationStart>();

  TestBed.configureTestingModule({ providers: [{ provide: Router, useValue: { events } }] });
  const fixture = TestBed.createComponent(HomeOpeningFixture);
  const opening = TestBed.inject(HomeOpening);
  const header = {
    container: fixture.componentInstance.container,
    field: document.createElement('header'),
    mark: document.createElement('span'),
  };
  const advance = (ms: number) => {
    vi.advanceTimersByTime(ms);
    fixture.detectChanges();
  };
  const begin = () => {
    const serializer = new DefaultUrlSerializer();

    opening.begin({
      links: {
        other: serializer.parse('/other'),
        signup: serializer.parse('/signup'),
        recovery: serializer.parse('/recovery'),
      },
    });

    fixture.detectChanges();
  };

  return { fixture, opening, events, header, begin, advance };
}

it.each([
  ['before the limit', 2199, false],
  ['during the rise', 2350, true],
  ['during the turn', 2900, true],
] as const)('delivers Home immediately %s', (_label, ms, slow) => {
  const { fixture, opening, events, header, begin, advance } = setup();

  begin();
  events.next(new NavigationStart(1, '/home', 'imperative'));
  advance(ms);
  expect(opening.slow()).toBe(slow);
  expect(opening.carried()).toBe(true);
  opening.complete(header);
  fixture.detectChanges();

  expect(opening.header()).toBe(header);
  expect(opening.arriving()).toBe(slow);
  expect(opening.pending()).toBe(false);
  expect(opening.slow()).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('uses the same threshold for a signed-in unlock and leaves motion to the view', () => {
  const { fixture, opening, header, advance } = setup();

  opening.begin();
  fixture.detectChanges();
  advance(2199);

  expect(opening.carried()).toBe(false);
  expect(opening.slow()).toBe(false);

  advance(1);

  expect(opening.slow()).toBe(true);

  opening.complete(header);
  fixture.detectChanges();

  expect(opening.header()).toBe(header);
  expect(opening.pending()).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ['failure before the limit', 500],
  ['failure after the limit', 2600],
  ['no local copy', 750],
  ['offline without an authorized local vault', 2300],
] as const)('releases the cover and pending keys after %s', (_label, ms) => {
  const { fixture, opening, begin, advance } = setup();
  const discard = vi.fn();

  begin();
  opening.onCancel(discard);
  advance(ms);
  opening.cancel();
  fixture.detectChanges();

  expect(opening.pending()).toBe(false);
  expect(opening.header()).toBeNull();
  expect(opening.slow()).toBe(false);
  expect(discard).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['cancel', 'lock', 'sign-out', 'pagehide', 'back'] as const)('cleans up an active opening on %s', (event) => {
  const { fixture, opening, events, begin, advance } = setup();
  const invalidated = new AbortController();
  const discard = vi.fn();

  begin();
  opening.watch(invalidated.signal);
  opening.onCancel(discard);
  advance(2400);

  switch (event) {
    case 'cancel':
      opening.cancel();
      break;
    case 'pagehide':
      window.dispatchEvent(new Event('pagehide'));
      break;
    case 'back':
      events.next(new NavigationStart(1, '/passkey/sign-in', 'popstate'));
      break;
    default:
      invalidated.abort();
  }

  fixture.detectChanges();

  expect(opening.pending()).toBe(false);
  expect(opening.slow()).toBe(false);
  expect(discard).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
