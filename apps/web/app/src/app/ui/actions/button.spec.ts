import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { Button } from './button';
import { ButtonProgress } from './button-progress';

import type { ButtonSize, ButtonVariant } from '@visomi-stack/web-frontend-ui';

@Component({
  imports: [Button],
  template: `<button
    appUI
    [variant]="variant()"
    [size]="size()"
    [disabled]="disabled()"
    [type]="type()"
    aria-label="Example action"
    (click)="activated()"
  >
    Action
  </button>`,
})
class NativeButton {
  readonly variant = signal<ButtonVariant>('primary');
  readonly size = signal<ButtonSize>('md');
  readonly disabled = signal(false);
  readonly type = signal<'button' | 'submit'>('button');

  readonly activated = vi.fn();
}

describe('native Angular button', () => {
  it('preserves native attributes and events when changing visual options', async () => {
    const fixture = TestBed.createComponent(NativeButton);

    await fixture.whenStable();

    const element = fixture.nativeElement.querySelector('button') as HTMLButtonElement;

    expect(element.type).toBe('button');
    expect(element.getAttribute('aria-label')).toBe('Example action');
    element.click();
    expect(fixture.componentInstance.activated).toHaveBeenCalledOnce();
    fixture.componentInstance.variant.set('secondary');
    fixture.componentInstance.size.set('sm');

    await fixture.whenStable();

    expect(element.classList.contains('border-zinc-500')).toBe(true);
    expect(element.classList.contains('px-3')).toBe(true);
    expect(element.classList.contains('bg-blue-600')).toBe(false);
    fixture.componentInstance.disabled.set(true);

    await fixture.whenStable();

    expect(element.disabled).toBe(true);
    element.click();
    expect(fixture.componentInstance.activated).toHaveBeenCalledOnce();
  });

  it('preserves native form submission', async () => {
    const fixture = TestBed.createComponent(NativeButton);
    const form = document.createElement('form');
    const submitted = vi.fn((event: Event) => event.preventDefault());

    fixture.componentInstance.type.set('submit');

    await fixture.whenStable();

    form.addEventListener('submit', submitted);
    form.append(fixture.nativeElement);
    document.body.append(form);

    try {
      const element = fixture.nativeElement.querySelector('button') as HTMLButtonElement;

      expect(element.form).toBe(form);
      element.click();
      expect(submitted).toHaveBeenCalledOnce();
    } finally {
      form.remove();
    }
  });
});

@Component({
  imports: [Button],
  template: `
    <button appUI #save="appButton" uiBusyDelay="300" (click)="save.track(work())">Save</button>

    <button appUI uiBusyDelay="300">Cancel</button>
  `,
})
class PendingButton {
  readonly work = vi.fn<() => Promise<void>>();
}

it('keeps focus, blocks repeated activation and announces only work that outlasts the delay', async () => {
  const fixture = TestBed.createComponent(PendingButton);
  const progress = TestBed.inject(ButtonProgress);

  await fixture.whenStable();

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    const [save, cancel] = (fixture.nativeElement as HTMLElement).querySelectorAll('button');
    const work = fixture.componentInstance.work;
    let finish!: () => void;

    work.mockResolvedValueOnce(undefined);
    save.focus();
    save.click();
    fixture.detectChanges();

    await Promise.resolve();

    fixture.detectChanges();
    vi.advanceTimersByTime(300);

    expect(save.getAttribute('aria-busy')).toBe('false');
    expect(progress.active()).toBe(false);

    work.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );

    save.click();
    fixture.detectChanges();

    expect(save.getAttribute('aria-disabled')).toBe('true');
    expect(save.disabled).toBe(false);
    expect(document.activeElement).toBe(save);

    save.click();
    expect(work).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(299);
    fixture.detectChanges();
    expect(save.getAttribute('aria-busy')).toBe('false');

    vi.advanceTimersByTime(1);
    fixture.detectChanges();
    expect(save.getAttribute('aria-busy')).toBe('true');
    expect(cancel.getAttribute('aria-busy')).toBe('false');
    expect(progress.active()).toBe(true);

    finish();

    await Promise.resolve();

    fixture.detectChanges();

    expect(save.getAttribute('aria-busy')).toBe('false');
    expect(save.hasAttribute('aria-disabled')).toBe(false);
    expect(progress.active()).toBe(false);
    expect(document.activeElement).toBe(save);
  } finally {
    vi.useRealTimers();
  }
});
