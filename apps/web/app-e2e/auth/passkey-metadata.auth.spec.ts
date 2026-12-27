import { expect, test, signup } from './support/fixtures';

const createdAt = '2026-01-02T10:30:00.000Z';
const lastUsedAt = '2026-01-03T11:45:00.000Z';
const passkey = {
  id: '11111111-1111-4111-8111-111111111111',
  credentialId: 'AQ',
  label: 'Travel key',
  labelIsCustom: true,
  providerName: '1Password',
  createdAt,
  lastUsedAt,
  backupEligible: true,
  backupState: false,
  combined: true,
};

for (const [locale, label, kind, never] of [
  ['en', 'Name', 'Saved to your Apple or Google account', 'Not used yet'],
  ['es', 'Nombre', 'Guardada en tu cuenta de Apple o Google', 'Aún no se ha usado'],
] as const) {
  test(
    `${locale} passkey settings show available metadata and preserve its custom name`,
    { tag: '@passkeys' },
    async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 844 });

      await signup(page);

      await page.route('**/api/vault/unlock-passkeys', (route) => route.fulfill({ json: { credentials: [passkey] } }));

      await page.goto(`/${locale}/vault/passkeys`);

      await expect(page.getByRole('heading', { name: 'Travel key', exact: true })).toBeVisible();

      await expect(page.locator('time').first()).toHaveAttribute('datetime', createdAt);

      await expect(page.locator('time').nth(1)).toHaveAttribute('datetime', lastUsedAt);

      await expect(page.getByText(passkey.providerName, { exact: true })).toBeVisible();

      await expect(page.getByText(kind, { exact: true })).toBeVisible();

      await expect(page.getByLabel(label, { exact: true })).toHaveValue(passkey.label);

      const overflow = await page
        .locator('dd')
        .evaluateAll((elements) => elements.some((element) => element.scrollWidth > element.clientWidth));

      expect(overflow).toBe(false);

      await page.unroute('**/api/vault/unlock-passkeys');

      await page.route('**/api/vault/unlock-passkeys', (route) =>
        route.fulfill({ json: { credentials: [{ ...passkey, lastUsedAt: null, providerName: null }] } }),
      );

      await page.reload();

      await expect(page.getByText(never, { exact: true })).toBeVisible();
    },
  );
}
