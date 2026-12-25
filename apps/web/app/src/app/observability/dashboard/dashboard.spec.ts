import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { ReplaySubject } from 'rxjs';
import { Session } from '@nive/web-angular/auth/session/session';

import { ObservabilityDashboard } from './dashboard';
import { ObservabilityDashboardApi } from './dashboard-api';

import type { ObservabilitySnapshot, TelemetryGroup } from '@visomi-stack/web-shared-observability';

it('separates product flows and shows uncovered chart buckets as accessible gaps', async () => {
  const empty = { count: 0, failed: 0, cancelled: 0, notFound: 0, failureRate: 0, p50: null, p95: null };
  const activities: Pick<TelemetryGroup, 'kind' | 'feature' | 'name' | 'key'>[] = [
    { kind: 'flow', feature: 'auth', name: 'signin_password', key: 'flow signin_password' },
    { kind: 'phase', feature: 'vault', name: 'webauthn_result', key: 'phase webauthn_result' },
    { kind: 'signal', feature: 'auth', name: 'auth.session.lost', key: 'signal auth.session.lost' },
    { kind: 'product_flow', feature: 'onboarding', name: 'onboarding.goal', key: 'product_flow onboarding.goal' },
  ];
  const groups = activities.map((group) => ({ ...empty, count: 1, failed: 1, failureRate: 1, ...group }));
  const snapshot: ObservabilitySnapshot = {
    state: 'ready',
    limited: true,
    coveredRange: { start: 1, end: 2 },
    backend: {
      groups: [],
      operations: [],
      failures: [],
      series: [
        {
          feature: 'api',
          buckets: [
            { at: 0, metrics: null },
            { at: 1_000, metrics: empty },
          ],
        },
      ],
    },
    usage: {
      groups,
      failures: groups.map(({ key, feature, name }) => ({
        key,
        feature,
        name,
        category: 'error',
        count: 2,
        at: 1_000,
        traceId: 'a'.repeat(32),
      })),
    },
  };

  const response = new ReplaySubject<ObservabilitySnapshot>(1);

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: Session,
        useValue: { full: () => true, user: () => ({ role: 'admin' }), snapshot: () => ({ method: 'password' }) },
      },
      { provide: ObservabilityDashboardApi, useValue: { snapshot: () => response } },
    ],
  });
  const fixture = TestBed.createComponent(ObservabilityDashboard);

  await fixture.whenStable();

  const view = fixture.nativeElement as HTMLElement;
  const heading = view.querySelector('h1');
  const placeholders = view.querySelector('[data-dashboard-skeleton]');

  expect(heading?.textContent).toContain('Observability');
  expect(placeholders?.querySelectorAll('[appUI="skeleton"]').length).toBeGreaterThan(20);
  expect(placeholders?.querySelector('[data-loading-skeleton] [role="status"]')?.classList.contains('sr-only')).toBe(
    true,
  );

  expect(placeholders?.querySelector('app-centered-loader')).toBeNull();
  expect(view.textContent).not.toContain('Loading telemetry');

  response.next(snapshot);

  await vi.waitFor(() => expect(view.querySelector('[data-dashboard-skeleton]')).toBeNull());

  expect(view.querySelector('h1')).toBe(heading);

  const general = view.querySelector('[aria-labelledby="observability-summary"]')!;
  const product = view.querySelector('[aria-labelledby="observability-product-flows"]')!;
  const generalFailures = general.querySelector('[aria-labelledby="observability-summary-failures"]')!;
  const productFailures = product.querySelector('[aria-labelledby="observability-product-flows-failures"]')!;

  for (const name of ['signin_password', 'webauthn_result', 'auth.session.lost']) {
    expect(general.querySelector('table')?.textContent).toContain(name);
    expect(generalFailures.textContent).toContain(name);
    expect(product.textContent).not.toContain(name);
  }
  expect(product.querySelector('table')?.textContent).toContain('onboarding.goal');
  expect(productFailures.textContent).toContain('onboarding.goal');
  expect(productFailures.textContent).toContain('2 occurrences');
  expect(general.textContent).not.toContain('onboarding.goal');

  const charts = view.querySelector('[aria-labelledby="observability-charts"]')!;
  const volume = charts.querySelector('[aria-labelledby="observability-series-api observability-series-api-volume"]')!;
  const [uncovered, covered] = charts.querySelectorAll('tbody tr');

  expect(charts.querySelector('[role="status"]')?.textContent).toContain('reached its search limit');
  expect(charts.querySelector('[role="status"]')?.textContent).toContain('Covered range (UTC)');
  expect(charts.querySelector('#observability-series-api-gaps')?.textContent).toContain('no data');
  expect(volume.getAttribute('aria-describedby')).toContain('observability-series-api-gaps');
  expect(volume.querySelectorAll('circle')).toHaveLength(1);
  expect(uncovered.querySelector('td')?.textContent).toContain('No data');
  expect(covered.querySelector('td')?.textContent).toMatch(/0\s*$/);
});
