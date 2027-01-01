import { merchantWritesEnabled } from '@nive/finance';
import type { Locator } from '@playwright/test';

import { expect } from './fixtures';

export const merchantShortcut = merchantWritesEnabled
  ? { labels: ['Merchants'], paths: ['merchants'] }
  : { labels: [], paths: [] };

export async function expectUnlinkedCopyMerchant(form: Locator, label: string) {
  const picker = form.getByRole('combobox', { name: label, exact: true });

  if (merchantWritesEnabled) {
    await expect(picker).toHaveValue('none');

    await expect(
      form.getByText(/Merchant identification stays in Personal|La identificación del comercio se queda en Personal/),
    ).toHaveCount(0);
  } else {
    await expect(picker).toHaveCount(0);
  }
}
