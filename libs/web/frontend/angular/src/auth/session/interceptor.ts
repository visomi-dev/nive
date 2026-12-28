import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse, type HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { catchError, from, switchMap, throwError } from 'rxjs';

import { Session } from './session';

export const authInterceptor: HttpInterceptorFn = (request, next) => {
  const document = inject(DOCUMENT);
  const origin = document.location?.origin;
  const url = new URL(request.url, origin || 'http://localhost');

  if (!origin || url.origin !== origin || !url.pathname.startsWith('/api/')) {
    return next(request);
  }

  const session = inject(Session);

  if (session.offlineOwnerId?.() && url.pathname !== '/api/auth/session') {
    return throwError(() => new HttpErrorResponse({ status: 0 }));
  }

  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
    return next(request);
  }

  return from(session.token()).pipe(
    switchMap((token) => next(request.clone({ setHeaders: { 'X-CSRF-Token': token } }))),
    catchError((error: unknown) => {
      if (error instanceof HttpErrorResponse && error.error?.error === 'csrf_invalid') {
        session.invalidateToken();
      }

      return throwError(() => error);
    }),
  );
};
