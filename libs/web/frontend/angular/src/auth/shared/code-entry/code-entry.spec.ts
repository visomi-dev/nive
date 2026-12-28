import { Component, signal, viewChild } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { CodeEntry } from './code-entry';

it('submits a text code explicitly and clears it when the listener does not become busy', async () => {
  const fixture = TestBed.createComponent(CodeEntry);
  const received = vi.fn();

  fixture.componentInstance.confirmed.subscribe(received);

  await fixture.whenStable();

  const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;

  input.value = '001234';
  input.dispatchEvent(new Event('input', { bubbles: true }));

  await fixture.whenStable();

  expect(received).not.toHaveBeenCalled();
  fixture.nativeElement.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

  await fixture.whenStable();

  expect(received).toHaveBeenCalledWith('001234');
  expect(input.value).toBe('');
  expect(input.disabled).toBe(false);
  expect(fixture.componentInstance.fields.code().touched()).toBe(false);
  expect(input.type).toBe('text');
  expect(input.name).toBe('verification.code');
  expect(input.form).not.toBeNull();
  expect(input.hasAttribute('maxlength')).toBe(false);
  expect(input.hasAttribute('pattern')).toBe(false);
  expect(input.autocomplete).toBe('one-time-code');
  expect(input.inputMode).toBe('numeric');
  expect(input.labels?.[0].textContent).toBe('Verification code');
  expect(input.getAttribute('aria-describedby')).toBe('verification-code-help');
});

it('accepts backup codes without imposing a numeric code format', async () => {
  const fixture = TestBed.createComponent(CodeEntry);

  const received = vi.fn();

  fixture.componentInstance.confirmed.subscribe((code) => {
    received(code);
    fixture.componentRef.setInput('busy', true);
  });

  await fixture.whenStable();

  fixture.componentInstance.fields.code().value.set('001');
  fixture.componentRef.setInput('auto-submit', true);
  fixture.componentRef.setInput('backup', true);

  await fixture.whenStable();

  const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;

  expect(input.value).toBe('');
  expect(input.autocomplete).toBe('one-time-code');
  expect(input.inputMode).toBe('text');
  expect(input.name).toBe('verification.code');
  expect(input.getAttribute('maxlength')).toBeNull();

  input.value = ' SYNTHETIC- BACKUP ';
  input.dispatchEvent(new Event('input', { bubbles: true }));

  await fixture.whenStable();

  expect(fixture.componentInstance.fields().valid()).toBe(true);

  fixture.nativeElement.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

  await fixture.whenStable();

  expect(received).toHaveBeenCalledExactlyOnceWith('SYNTHETIC-BACKUP');
  expect(input.value).toBe('SYNTHETIC-BACKUP');
  expect(input.disabled).toBe(true);

  fixture.componentRef.setInput('backup', false);

  await fixture.whenStable();

  const numericInput = fixture.nativeElement.querySelector('input') as HTMLInputElement;

  expect(numericInput.value).toBe('');
  expect(numericInput.disabled).toBe(true);
});

it('replaces the selected digits with a formatted paste up to the available length', async () => {
  const fixture = TestBed.createComponent(CodeEntry);
  const received = vi.fn();

  fixture.componentInstance.confirmed.subscribe(received);
  fixture.componentInstance.fields.code().value.set('009956');

  await fixture.whenStable();

  const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;
  const paste = new Event('paste', { bubbles: true, cancelable: true });

  Object.defineProperty(paste, 'clipboardData', { value: { getData: () => ' 1-2-3 ' } });
  input.setSelectionRange(2, 4);
  input.dispatchEvent(paste);

  await fixture.whenStable();

  expect(paste.defaultPrevented).toBe(true);
  expect(input.value).toBe('001256');
  expect(input.selectionStart).toBe(4);
  expect(input.selectionEnd).toBe(4);
  expect(fixture.componentInstance.fields.code().value()).toBe('001256');
  expect(received).not.toHaveBeenCalled();
});

it('focuses its own invalid control even when another form has an invalid field', async () => {
  const otherForm = document.createElement('form');
  const otherInput = document.createElement('input');

  otherInput.setAttribute('aria-invalid', 'true');
  otherForm.append(otherInput);
  document.body.prepend(otherForm);

  try {
    const fixture = TestBed.createComponent(CodeEntry);

    await fixture.whenStable();

    const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;

    fixture.nativeElement.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await fixture.whenStable();

    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toBe('verification-code-help verification-code-error');
    expect(fixture.nativeElement.querySelector('#verification-code-error').textContent).toBe('Complete this field.');
  } finally {
    otherForm.remove();
  }
});

it('marks an edit as touched on blur and presents errors after submission', async () => {
  const fixture = TestBed.createComponent(CodeEntry);

  await fixture.whenStable();

  const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;

  input.value = '001';
  input.dispatchEvent(new Event('input', { bubbles: true }));

  await fixture.whenStable();

  expect(input.hasAttribute('aria-invalid')).toBe(false);

  input.focus();
  input.blur();

  await fixture.whenStable();

  expect(fixture.componentInstance.fields.code().touched()).toBe(true);
  expect(input.hasAttribute('aria-invalid')).toBe(false);

  fixture.nativeElement.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

  await fixture.whenStable();

  expect(input.getAttribute('aria-invalid')).toBe('true');
  expect(fixture.nativeElement.querySelector('#verification-code-error').textContent).toBe('Enter the 6-digit code.');
});

@Component({
  imports: [CodeEntry],
  template: '<app-code-entry auto-submit [busy]="busy()" (confirmed)="verify($event)" />',
})
class VerificationHost {
  readonly entry = viewChild.required(CodeEntry);

  readonly busy = signal(false);

  readonly received = vi.fn();

  verify(code: string): void {
    this.received(code);
    this.busy.set(true);
  }
}

it('keeps the auto-submitted code while busy and clears it for a deliberate retry after failure', async () => {
  const fixture = TestBed.createComponent(VerificationHost);
  const { busy, entry, received } = fixture.componentInstance;

  await fixture.whenStable();

  const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;
  const help = fixture.nativeElement.querySelector('#verification-code-help') as HTMLElement;

  const enter = (value: string) => {
    input.value = value;
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
  };

  expect(help.classList.contains('sr-only')).toBe(true);
  expect(input.getAttribute('aria-describedby')).toBe(help.id);
  expect(fixture.nativeElement.querySelector('button[type=submit]')).toBeNull();

  enter('00123');
  fixture.nativeElement.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  enter('00 12-345');

  await fixture.whenStable();

  expect(received).not.toHaveBeenCalled();

  enter('00 12-34');
  enter('001234');

  await fixture.whenStable();

  expect(received).toHaveBeenCalledExactlyOnceWith('001234');
  expect(input.value).toBe('001234');
  expect(input.disabled).toBe(true);

  enter('123456');
  expect(received).toHaveBeenCalledTimes(1);

  busy.set(false);

  await fixture.whenStable();

  expect(received).toHaveBeenCalledTimes(1);
  expect(input.value).toBe('');
  expect(input.disabled).toBe(false);
  expect(input.hasAttribute('aria-invalid')).toBe(false);
  expect(entry().fields.code().touched()).toBe(false);
  expect(fixture.nativeElement.querySelector('#verification-code-error').hidden).toBe(true);

  enter('123456');

  await fixture.whenStable();

  expect(received.mock.calls).toEqual([['001234'], ['123456']]);
});

it('preserves a partially entered code during an unrelated busy period', async () => {
  const fixture = TestBed.createComponent(VerificationHost);
  const { busy, received } = fixture.componentInstance;

  await fixture.whenStable();

  const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;

  input.value = '001';
  input.dispatchEvent(new InputEvent('input', { bubbles: true }));
  busy.set(true);

  await fixture.whenStable();

  expect(input.value).toBe('001');
  expect(input.disabled).toBe(true);

  busy.set(false);

  await fixture.whenStable();

  expect(input.value).toBe('001');
  expect(input.disabled).toBe(false);
  expect(received).not.toHaveBeenCalled();
});
