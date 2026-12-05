import { TestBed } from '@angular/core/testing';

import { CopyCode } from './copy-code';

it.each([
  [true, 'Copied to the clipboard.'],
  [false, 'Select the text and copy it manually.'],
])('copies the exact code and announces the result when clipboard access is %s', async (allowed, message) => {
  const clipboard = navigator.clipboard;
  const writeText = vi.fn().mockImplementation(async () => {
    if (!allowed) {
      throw new Error('clipboard_unavailable');
    }
  });

  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

  try {
    const fixture = TestBed.createComponent(CopyCode);
    const host = fixture.nativeElement as HTMLElement;

    fixture.componentRef.setInput('label', 'Copy command');
    fixture.componentRef.setInput('code', 'nive init\n');

    await fixture.whenStable();

    host.querySelector('button')!.click();

    await fixture.whenStable();

    expect(writeText).toHaveBeenCalledExactlyOnceWith('nive init\n');
    expect(host.querySelector('[role="status"]')?.textContent).toBe(message);

    fixture.componentRef.setInput('code', 'nive join');

    await fixture.whenStable();

    expect(host.querySelector('[role="status"]')?.textContent).toBe('');
  } finally {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
  }
});
