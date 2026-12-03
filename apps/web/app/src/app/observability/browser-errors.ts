import { HttpErrorResponse } from '@angular/common/http';
import type { ErrorHandler } from '@angular/core';
import { Service, inject, isDevMode } from '@angular/core';

import { BrowserTelemetry } from './browser-telemetry';

@Service({ autoProvided: false })
export class BrowserErrors implements ErrorHandler {
  private readonly telemetry = inject(BrowserTelemetry);

  handleError(error: unknown): void {
    if (isDevMode()) {
      console.error(error);
    }

    if (!(error instanceof HttpErrorResponse)) {
      this.telemetry.report('unhandled_exception', error);
    }
  }
}
