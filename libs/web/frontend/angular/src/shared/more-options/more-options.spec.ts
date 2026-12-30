import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { Button } from '../../ui/actions/button';
import { ActionRow } from '../action-row/action-row';

import { MoreOptions } from './more-options';

@Component({
  imports: [MoreOptions, ActionRow, Button],
  template: `
    <app-more-options>
      <button
        appUI
        variant="ghost"
        app-action-row
        icon="edit"
        type="button"
        [disabled]="disabled()"
        [uiBusy]="pending()"
        (click)="edit()"
      >
        Edit
      </button>
    </app-more-options>
  `,
})
class OptionsHost {
  readonly disabled = signal(false);
  readonly pending = signal(false);

  readonly edit = vi.fn();
}

async function setup() {
  const fixture = TestBed.createComponent(OptionsHost);

  await fixture.whenStable();

  const host: HTMLElement = fixture.nativeElement;
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup]')!;
  const panel = host.querySelector('dialog')!;
  const action = panel.querySelector<HTMLButtonElement>('button[app-action-row]')!;

  panel.showModal = vi.fn(() => {
    panel.open = true;
  });

  panel.close = vi.fn(() => {
    panel.open = false;
  });

  return { fixture, trigger, panel, action };
}

it('opens and closes with the native dialog and exposes its name and expanded state', async () => {
  const { fixture, trigger, panel } = await setup();

  expect(trigger.getAttribute('aria-label')).toBe('More options');
  expect(panel.getAttribute('aria-label')).toBe('More options');
  expect(trigger.getAttribute('aria-expanded')).toBe('false');

  trigger.click();

  await fixture.whenStable();

  expect(panel.showModal).toHaveBeenCalledOnce();
  expect(trigger.getAttribute('aria-expanded')).toBe('true');

  const escape = new Event('cancel', { cancelable: true });

  panel.dispatchEvent(escape);

  await fixture.whenStable();

  expect(escape.defaultPrevented).toBe(true);
  expect(panel.close).toHaveBeenCalledOnce();
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
});

it('keeps disabled and pending rows in the dialog and closes on action selection', async () => {
  const { fixture, trigger, panel, action } = await setup();

  trigger.click();
  fixture.componentInstance.disabled.set(true);

  await fixture.whenStable();

  action.click();
  expect(panel.open).toBe(true);
  expect(fixture.componentInstance.edit).not.toHaveBeenCalled();

  fixture.componentInstance.disabled.set(false);
  fixture.componentInstance.pending.set(true);

  await fixture.whenStable();

  action.click();
  expect(panel.open).toBe(true);
  expect(fixture.componentInstance.edit).not.toHaveBeenCalled();

  fixture.componentInstance.pending.set(false);

  await fixture.whenStable();

  action.click();
  expect(panel.close).toHaveBeenCalledOnce();
  expect(panel.open).toBe(false);
  expect(fixture.componentInstance.edit).toHaveBeenCalledOnce();
});

it('dismisses a backdrop click and keeps a click inside the dialog padding', async () => {
  const { fixture, trigger, panel } = await setup();

  vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 40, 120, 80));
  trigger.click();

  panel.dispatchEvent(new MouseEvent('pointerdown', { clientX: 22, clientY: 42, bubbles: true }));
  panel.dispatchEvent(new MouseEvent('click', { clientX: 22, clientY: 42, bubbles: true }));

  expect(panel.open).toBe(true);

  panel.dispatchEvent(new MouseEvent('pointerdown', { clientX: 22, clientY: 42, bubbles: true }));
  panel.dispatchEvent(new MouseEvent('click', { clientX: 10, clientY: 20, bubbles: true }));

  expect(panel.open).toBe(true);

  panel.dispatchEvent(new MouseEvent('pointerdown', { clientX: 10, clientY: 20, bubbles: true }));
  panel.dispatchEvent(new MouseEvent('click', { clientX: 10, clientY: 20, bubbles: true }));

  await fixture.whenStable();

  expect(panel.open).toBe(false);
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
});
