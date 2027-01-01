import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { spendingSeries, type SpendingSeries } from '@nive/finance';

import { LedgerDay } from '../../finance/personal/ledger-day';

import { SpendingCharts } from './spending-charts';

function setup(
  series: SpendingSeries,
  canAdd = true,
  area: 'personal' | 'household' = 'personal',
  today = '2026-01-29',
) {
  TestBed.configureTestingModule({
    imports: [SpendingCharts],
    providers: [provideRouter([]), { provide: LedgerDay, useValue: { today: signal(today) } }],
  });
  const fixture = TestBed.createComponent(SpendingCharts);

  fixture.componentRef.setInput('series', series);
  fixture.componentRef.setInput('area', area);
  fixture.componentRef.setInput('can-add', canAdd);
  fixture.detectChanges();

  const host = fixture.nativeElement as HTMLElement;
  const button = (name: string) =>
    [...host.querySelectorAll('button')].find(
      (item) => (item.getAttribute('aria-label') ?? item.textContent?.trim()) === name,
    )!;
  const click = (name: string) => {
    button(name).click();
    fixture.detectChanges();
  };
  const total = () => host.querySelector('[data-chart-total]')?.textContent?.trim();
  const comparison = () => host.querySelector('[data-chart-comparison]')?.textContent?.trim();
  const groups = () =>
    [...host.querySelectorAll('#chart-groups .group-values')].map((row) =>
      row.querySelector('span')?.textContent?.trim(),
    );

  return { host, button, click, total, comparison, groups, render: () => fixture.detectChanges() };
}

const series = () =>
  spendingSeries([
    { date: '2025-05-01', currency: 'MXN', groups: [['Dining', 700n]] },
    {
      date: '2025-12-01',
      currency: 'MXN',
      groups: [
        ['Dining', 400n],
        ['Travel', 100n],
      ],
    },
    { date: '2025-12-31', currency: 'MXN', groups: [['Late expense', 200n]] },
    {
      date: '2026-01-02',
      currency: 'MXN',
      groups: [
        ['Dining', 200n],
        ['Books', 100n],
      ],
    },
    { date: '2026-01-02', currency: 'MXN', shared: 550n },
    { date: '2026-03-01', currency: 'MXN', groups: [['Food', 200n]] },
    { date: '2026-01-03', currency: 'USD', groups: [['Travel', 25_000n]] },
  ]);

it('starts in the current month and updates totals and groups when a named column is selected', () => {
  const view = setup(series());

  expect(view.button('January 2026, $3').getAttribute('aria-pressed')).toBe('true');
  expect(view.button('November 2025, $0')).toBeDefined();
  expect(view.total()).toBe('$3');
  expect(view.comparison()).toBe('$2 less than you spent from December 1 to 29');
  expect(view.host.querySelector('#charts-group-comparison')?.textContent?.trim()).toBe('Change from December 1 to 29');
  expect(view.host.querySelector('#chart-groups')?.getAttribute('aria-describedby')).toBe('charts-group-comparison');
  expect(view.host.querySelector('.chart-scale')?.textContent?.trim()).toBe('$7');
  expect(view.groups()).toEqual(['Dining', 'Books', 'Travel']);
  expect(view.host.textContent).toContain('For Household: $5.50, separate');

  view.click('December 2025, $7');

  expect(view.button('December 2025, $7').getAttribute('aria-pressed')).toBe('true');
  expect(view.button('January 2026, $3').getAttribute('aria-pressed')).toBe('false');
  expect(view.total()).toBe('$7');
  expect(view.comparison()).toBe('No spending in November');
  expect(view.host.querySelector('#charts-group-comparison')?.textContent?.trim()).toBe('Change from November');
  expect(view.groups()).toEqual(['Dining', 'Late expense', 'Travel']);
  expect(view.host.textContent).not.toContain('For Household:');
});

it('pages to the first expense and the last future expense with disabled end controls', () => {
  const view = setup(series());

  expect(view.button('Earlier months').disabled).toBe(false);
  view.click('Earlier months');
  expect(view.button('May 2025, $7')).toBeDefined();
  expect(view.button('Earlier months').disabled).toBe(true);

  view.click('Later months');
  expect(view.button('March 2026, $2').getAttribute('aria-pressed')).toBe('true');
  expect(view.button('Later months').disabled).toBe(true);
});

it('switches currencies without mixing totals', () => {
  const view = setup(series());
  const select = view.host.querySelector('select')!;

  expect(select.value).toBe('MXN');
  select.value = 'USD';
  select.dispatchEvent(new Event('change'));

  view.render();

  expect(view.total()).toBe('$250');
  expect(view.button('January 2026, $250').getAttribute('aria-pressed')).toBe('true');
  expect(view.groups()).toEqual(['Travel']);
  expect(view.button('Earlier months').disabled).toBe(true);
  expect(view.button('Later months').disabled).toBe(true);
});

it.each([
  ['household', 'No group'],
  ['personal', 'Uncategorized'],
] as const)('ranks ungrouped spending alongside named groups in %s', (area, ungrouped) => {
  const groups = Array.from({ length: 9 }, (_, index) => [`Group ${index + 1}`, BigInt(index + 1)] as const);
  const view = setup(
    spendingSeries([
      {
        date: '2025-12-01',
        currency: 'MXN',
        groups: [
          ['Group 9', 9n],
          ['Previous only', 500n],
        ],
      },
      { date: '2026-01-01', currency: 'MXN', groups: [...groups, [undefined, 200n]] },
    ]),
    true,
    area,
    '2026-01-01',
  );

  expect(view.groups()).toHaveLength(8);
  expect(view.groups().slice(0, 2)).toEqual([ungrouped, 'Group 9']);
  expect(view.host.querySelector('#charts-group-comparison')?.textContent?.trim()).toBe('Change from December 1');
  expect(view.host.querySelectorAll('.group-difference')[1]?.textContent?.trim()).toBe('No change');
  expect(view.host.querySelector('select')).toBeNull();
  expect(view.button('See all').getAttribute('aria-expanded')).toBe('false');
  view.click('See all');
  expect(view.groups()).toHaveLength(11);
  expect(view.groups().at(-1)).toBe('Previous only');
  view.click('Show fewer');
  expect(view.groups()).toHaveLength(8);
});

it.each([true, false])('shows the empty state with write access set to %s', (canAdd) => {
  const view = setup(new Map(), canAdd);

  expect(view.host.textContent).toContain('No expenses yet.');
  expect(view.host.querySelector('[aria-pressed]')).toBeNull();
  expect(view.host.querySelector('a[href="/personal/movements/add/expense"]')?.textContent?.trim()).toBe(
    canAdd ? 'Add expense' : undefined,
  );
});

it('uses the household symbol in the total, chart scale, and accessible month label', () => {
  const view = setup(
    spendingSeries([{ date: '2026-01-02', currency: 'EUR', groups: [['Groceries', 153600n]] }]),
    true,
    'household',
  );

  expect(view.total()).toBe('€1,536');
  expect(view.host.querySelector('.chart-scale')?.textContent?.trim()).toBe('€1,536');
  expect(view.button('January 2026, €1,536').getAttribute('aria-pressed')).toBe('true');
});
