import { Location } from '@angular/common';
import { inject } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { safeReturnTo } from '@nive/web-angular/auth/session/navigation';

import { vaultSetupReturn } from '../vault-navigation';

export function vaultUnlockReturn(value: string | null): string | null {
  if (value === '/') {
    return '/home';
  }

  if (value?.startsWith('/household?')) {
    return safeReturnTo(value, '/');
  }

  return vaultSetupReturn(value);
}

export const vaultUnlockTargetGuard: CanActivateFn = (_route, state) => {
  const location = inject(Location);
  const router = inject(Router);
  const target = router.parseUrl(state.url);

  const returnTo = target.queryParamMap.get('returnTo');

  if (returnTo && !vaultUnlockReturn(returnTo)) {
    return router.createUrlTree(['/vault']);
  }

  delete target.queryParams['returnTo'];

  target.fragment = null;
  delete target.queryParams['personalSetup'];
  const params = target.queryParamMap;
  const destination = safeReturnTo(router.serializeUrl(target), location.prepareExternalUrl('/'));

  if (
    destination?.startsWith('/vault?') ||
    destination?.startsWith('/vault/devices?') ||
    destination?.startsWith('/vault/words?') ||
    ['tenantId', 'scopeId', 'objectId'].every((id) => !params.has(id))
  ) {
    return true;
  }

  return router.createUrlTree(['/vault']);
};
