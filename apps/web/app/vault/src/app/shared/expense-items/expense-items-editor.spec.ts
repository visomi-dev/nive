import { TestBed } from '@angular/core/testing';

import { ExpenseItemsEditor } from './expense-items-editor';

function setOpen(row: HTMLDetailsElement, open: boolean) {
  row.open = open;
  row.dispatchEvent(new Event('toggle'));
}

it.each(['saved', 'new'])('reveals an invalid %s row and keeps the other open row', async (kind) => {
  const item = { name: 'Synthetic book', quantity: '1', amountMinor: '500' };
  const fixture = TestBed.createComponent(ExpenseItemsEditor);
  const host = fixture.nativeElement as HTMLElement;
  const rows = () => host.querySelectorAll<HTMLDetailsElement>('details details');
  const fill = (id: string, value: string) => {
    const input = host.querySelector<HTMLInputElement>(`#test-item-1-${id}`)!;

    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };

  fixture.componentRef.setInput('prefix', 'test');
  fixture.componentRef.setInput('currency', 'MXN');
  fixture.componentRef.setInput('items', kind === 'saved' ? [item, item] : [item]);
  fixture.detectChanges();

  setOpen(rows()[0], true);

  if (kind === 'saved') {
    setOpen(rows()[1], true);

    await fixture.whenStable();

    fill('name', '');
    fill('amount', '');
  } else {
    [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Add item')!.click();

    await fixture.whenStable();

    fill('price', '3');
  }

  setOpen(rows()[1], false);

  await fixture.whenStable();

  expect(fixture.componentInstance.read('1000')).toBeNull();

  await fixture.whenStable();

  expect([...rows()].map((row) => row.open)).toEqual([true, true]);
  expect(document.activeElement).toBe(rows()[1].querySelector('summary'));

  const message = rows()[1].querySelector('[aria-live="polite"]');

  expect(message?.classList.contains('sr-only')).toBe(false);
  expect(message?.textContent).toContain('Check each item’s name, quantity and amount.');
});
