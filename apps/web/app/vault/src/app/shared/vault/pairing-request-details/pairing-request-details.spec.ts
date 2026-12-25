import { TestBed } from '@angular/core/testing';
import type { PairingOrigin } from '@visomi-stack/shared-db';

import { PairingRequestDetails } from './pairing-request-details';

const unknownOrigin: PairingOrigin = {
  device: 'unknown',
  browser: 'unknown',
  os: 'unknown',
  requestedAt: '2026-12-24T12:00:00.000Z',
  country: null,
};

it.each([
  { origin: null, labels: ['Device'], value: 'Unknown' },
  { origin: unknownOrigin, labels: ['Device', 'Requested at'], value: 'Unknown' },
  { origin: { ...unknownOrigin, browser: 'Firefox' }, labels: ['Browser', 'Requested at'], value: 'Firefox' },
])('shows only the relevant origin facts for $labels', ({ origin, labels, value }) => {
  const view = TestBed.createComponent(PairingRequestDetails);

  view.componentRef.setInput('origin', origin);
  view.detectChanges();

  const host: HTMLElement = view.nativeElement;

  expect(Array.from(host.querySelectorAll('dt'), (label) => label.textContent)).toEqual(labels);
  expect(host.querySelector('dd')?.textContent.trim()).toBe(value);
});
