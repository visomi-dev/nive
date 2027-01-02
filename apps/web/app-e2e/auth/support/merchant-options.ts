import type { Locator } from '@playwright/test';

import { expect } from './fixtures';

export async function expectUnlinkedCopyMerchant(form: Locator, label: string) {
  const picker = form.getByRole('combobox', { name: label, exact: true });

  await expect(picker).toHaveValue('none');

  await expect(
    form.getByText(/Merchant identification stays in Personal|La identificación del comercio se queda en Personal/),
  ).toHaveCount(0);
}
