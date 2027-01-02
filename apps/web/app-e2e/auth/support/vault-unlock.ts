import type { Locator } from '@playwright/test';

import { expect } from './fixtures';

/**
 * Enters the PIN only if the vault asks for it. The field can show for a moment while the vault
 * opens by itself with the PIN entered in the other space.
 */
export async function unlockIfAsked(
  field: Locator,
  ready: Locator,
  pin: string,
  options?: { timeout: number },
): Promise<void> {
  await expect(async () => {
    const opened = await ready.isVisible();

    if (!opened) {
      await field.fill(pin, { timeout: 1_000 });
    }
  }).toPass({ timeout: 15_000, ...options });

  await expect(ready).toBeVisible(options);
}
