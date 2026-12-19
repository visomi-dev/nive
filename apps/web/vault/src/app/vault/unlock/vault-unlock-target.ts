import { Location } from '@angular/common';
import { inject } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { safeReturnTo } from '@nive/web-angular/auth/session/navigation';

export const vaultUnlockTargetGuard: CanActivateFn = (_route, state) => {
  const location = inject(Location);
  const router = inject(Router);
  const destination = safeReturnTo(state.url, location.prepareExternalUrl('/'));

  if (destination?.startsWith('/vault?')) {
    return true;
  }

  return router.createUrlTree(['/vault']);
};
