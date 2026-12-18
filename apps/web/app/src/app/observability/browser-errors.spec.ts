import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { ErrorHandler, provideBrowserGlobalErrorListeners } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { expect, it, vi } from 'vitest';

import { BrowserErrors } from './browser-errors';

it('writes a fixed browser diagnostic and ignores an HTTP failure', () => {
  const output = vi.spyOn(console, 'error').mockImplementation(() => undefined);

  try {
    const errors = new BrowserErrors();

    errors.handleError(new HttpErrorResponse({ status: 404 }));
    errors.handleError(new Error('SYNTHETIC_PRIVATE_BROWSER_CONTENT'));

    expect(output).toHaveBeenCalledExactlyOnceWith('app.browser_error');
  } finally {
    output.mockRestore();
  }
});

it('keeps global browser errors local and removes listeners on destruction', () => {
  const browser = new EventTarget();
  const output = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const remove = vi.spyOn(browser, 'removeEventListener');
  const error = new Event('error');
  const rejection = new Event('unhandledrejection');

  Object.assign(error, { error: new Error('SYNTHETIC_PRIVATE_BROWSER_CONTENT') });
  Object.assign(rejection, { reason: 'SYNTHETIC_PRIVATE_REJECTION' });

  try {
    TestBed.configureTestingModule({
      rethrowApplicationErrors: false,
      providers: [
        BrowserErrors,
        { provide: DOCUMENT, useValue: { defaultView: browser } },
        { provide: ErrorHandler, useExisting: BrowserErrors },
        provideBrowserGlobalErrorListeners(),
      ],
    });

    TestBed.inject(ErrorHandler);
    browser.dispatchEvent(error);
    browser.dispatchEvent(rejection);

    expect(output.mock.calls).toEqual([['app.browser_error'], ['app.browser_error']]);

    TestBed.resetTestingModule();

    expect(remove.mock.calls.map(([type]) => type).sort()).toEqual(['error', 'unhandledrejection']);

    browser.dispatchEvent(error);

    expect(output).toHaveBeenCalledTimes(2);
  } finally {
    TestBed.resetTestingModule();
    output.mockRestore();
  }
});
