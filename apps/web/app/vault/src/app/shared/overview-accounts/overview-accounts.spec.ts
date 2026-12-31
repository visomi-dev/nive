import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { OverviewAccounts } from './overview-accounts';

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [OverviewAccounts],
  template: `
    <section
      app-overview-accounts
      heading-id="example-accounts"
      detail-link="/example/accounts/detail"
      view-all-link="/example/accounts"
      [add-link]="add()"
      [rows]="rows"
    ></section>
  `,
})
class AccountsExample {
  readonly add = signal<string | null | undefined>(null);

  readonly rows = [{ id: 'cash', name: 'Synthetic cash', balance: '$50', archived: true }];
}

it('labels the section and preserves the location on all its links', async () => {
  TestBed.configureTestingModule({
    providers: [provideRouter([{ path: 'example', component: AccountsExample }])],
  });

  const harness = await RouterTestingHarness.create();
  const example = await harness.navigateByUrl('/example?entry=preview', AccountsExample);
  const section = harness.routeNativeElement!.querySelector('section')!;
  const addRow = section.querySelector('li:last-child')!;

  expect(section.getAttribute('aria-labelledby')).toBe('example-accounts');
  expect(section.querySelector('#example-accounts')?.textContent).toBe('Accounts');
  expect(section.querySelector('[aria-label="View all accounts"]')?.getAttribute('href')).toBe(
    '/example/accounts?entry=preview',
  );

  expect(section.querySelector('.workspace-entry-row')?.getAttribute('href')).toBe(
    '/example/accounts/detail?entry=preview#cash',
  );

  expect(section.querySelector('.workspace-entry-row')?.textContent).toMatch(
    /Synthetic cash\s*Archived account\s*\$50/,
  );

  expect(addRow.classList.contains('invisible')).toBe(true);
  expect(addRow.querySelector('a')?.hasAttribute('href')).toBe(false);

  example.add.set('/example/accounts/add');

  await harness.fixture.whenStable();

  expect(section.querySelector('li:last-child')).toBe(addRow);
  expect(addRow.classList.contains('invisible')).toBe(false);
  expect(addRow.querySelector('a')?.getAttribute('href')).toBe('/example/accounts/add?entry=preview');

  example.add.set(undefined);

  await harness.fixture.whenStable();

  expect(section.querySelectorAll('li')).toHaveLength(1);
});
