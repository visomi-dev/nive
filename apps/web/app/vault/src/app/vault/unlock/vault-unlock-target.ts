import { Location } from '@angular/common';
import { inject } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { safeReturnTo } from '@nive/web-angular/auth/session/navigation';

import { vaultSetupReturn } from '../vault-navigation';

export const vaultUnlockTargetGuard: CanActivateFn = (_route, state) => {
  const location = inject(Location);
  const router = inject(Router);
  const target = router.parseUrl(state.url);

  if (vaultSetupReturn(target.queryParamMap.get('returnTo'))) {
    delete target.queryParams['returnTo'];
  }

  const destination = safeReturnTo(router.serializeUrl(target), location.prepareExternalUrl('/'));

  if (destination?.startsWith('/vault?')) {
    return true;
  }

  return router.createUrlTree(['/vault']);
};
