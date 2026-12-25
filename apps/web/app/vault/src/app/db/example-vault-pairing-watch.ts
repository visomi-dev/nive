import { watchReconciliation } from '@nive/web-angular/shared/realtime/watch-reconciliation';

export function watchVaultPairing(view: Window, refresh: () => Promise<void>, connected: () => boolean, gap = 0) {
  const watch = watchReconciliation(view, refresh, connected, gap);

  // A newly opened view needs a snapshot even if the change predates its subscription.
  watch.wake();

  return watch;
}
