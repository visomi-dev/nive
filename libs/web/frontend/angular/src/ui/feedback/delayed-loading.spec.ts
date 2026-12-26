import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { PageLoader } from '../layout/page-loader/page-loader';

import { LoadingSkeleton } from './loading-skeleton';
import { LoadingStatus } from './loading-status';

@Component({
  imports: [PageLoader, LoadingSkeleton, LoadingStatus],
  template: `
    <h1>Example screen</h1>

    <app-page-loader delayed [active]="pending()" />

    @if (pending()) {
      <app-loading-skeleton delayed shape="rows" [wait-key]="attempt()" />

      <app-loading-status label="Checking access" />
    } @else if (failed()) {
      <p role="alert">Try again</p>
    } @else {
      <p>Ready</p>
    }
  `,
})
class ExampleScreen {
  readonly pending = signal(true);
  readonly failed = signal(false);
  readonly attempt = signal(0);
}

beforeEach(() => {
  document.documentElement.style.setProperty('--ui-loading-delay-ms', '2200');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
});

afterEach(() => {
  vi.useRealTimers();
  document.documentElement.style.removeProperty('--ui-loading-delay-ms');
});

function setup() {
  const fixture = TestBed.createComponent(ExampleScreen);

  fixture.detectChanges();

  const host: HTMLElement = fixture.nativeElement;
  const statuses = () => [...host.querySelectorAll('[role=status]')].map((node) => node.textContent?.trim());
  const advance = (ms: number) => {
    vi.advanceTimersByTime(ms);
    fixture.detectChanges();
  };

  return { fixture, host, statuses, advance, screen: fixture.componentInstance };
}

it.each(['short', 'long', 'failure'] as const)('renders a %s wait without holding progress', (outcome) => {
  const { fixture, host, statuses, advance, screen } = setup();

  expect(host.querySelector('h1')?.textContent).toBe('Example screen');
  expect(host.querySelector('app-loading-skeleton [aria-busy="true"]')).toBeTruthy();
  advance(outcome === 'long' ? 2199 : 100);

  expect(statuses()).toEqual(['', '', '']);
  expect(host.querySelector('[data-loading-skeleton]')).toBeNull();

  if (outcome === 'long') {
    advance(1);
    expect(statuses()).toEqual(['Loading page…', 'Loading…', 'Checking access']);
    expect(host.querySelector('[data-loading-skeleton]')).toBeTruthy();
  }

  screen.failed.set(outcome === 'failure');
  screen.pending.set(false);
  fixture.detectChanges();

  expect(host.querySelector('[data-loading-skeleton], .page-loader-indicator')).toBeNull();
  expect(statuses()).toEqual(['']);
  expect(host.textContent).toContain(outcome === 'failure' ? 'Try again' : 'Ready');
  advance(2200);
  expect(statuses()).toEqual(['']);
});

it('restarts the skeleton delay when another wait replaces the first', () => {
  const { fixture, screen, advance, statuses } = setup();

  advance(2100);

  screen.attempt.set(1);
  fixture.detectChanges();
  advance(2199);
  expect(statuses()[1]).toBe('');
  advance(1);
  expect(statuses()[1]).toBe('Loading…');
});

it('uses the elapsed document time if the account loader mounts after the document starts', () => {
  vi.advanceTimersByTime(1900);
  const fixture = TestBed.createComponent(PageLoader);

  fixture.componentRef.setInput('active', true);
  fixture.componentRef.setInput('delayed', true);
  fixture.componentRef.setInput('from-document-start', true);
  fixture.detectChanges();

  const host: HTMLElement = fixture.nativeElement;

  expect(host.querySelector('.page-loader-indicator')).toBeNull();
  vi.advanceTimersByTime(299);
  fixture.detectChanges();
  expect(host.querySelector('.page-loader-indicator')).toBeNull();
  vi.advanceTimersByTime(1);
  fixture.detectChanges();
  expect(host.querySelector('.page-loader-indicator')).toBeTruthy();
});
