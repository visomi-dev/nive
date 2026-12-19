import { HttpErrorResponse } from '@angular/common/http';
import { Service, type ErrorHandler } from '@angular/core';

@Service({ autoProvided: false })
export class BrowserErrors implements ErrorHandler {
  handleError(error: unknown): void {
    if (!(error instanceof HttpErrorResponse)) {
      console.error('app.browser_error');
    }
  }
}
