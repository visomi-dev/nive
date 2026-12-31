import { InjectionToken } from '@angular/core';

// VIS-741 preview. Change this source default to capture B, then remove the switch after review.
export const OVERVIEW_SHORTCUTS_VARIANT = new InjectionToken<'A' | 'B'>('Overview shortcuts variant', {
  factory: () => 'A',
});
