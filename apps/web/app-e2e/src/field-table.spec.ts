import { expect, test } from './support/fixtures';

for (const locale of ['en', 'es']) {
  test(
    `sign-up email field keeps its validation and associations through hydration in ${locale}`,
    {
      tag: ['@shell', '@sign-up'],
    },
    async ({ page, request }) => {
      const path = `/app/${locale}/auth/sign-up/password`;
      const response = await request.get(path);
      const html = await response.text();

      expect(html).toContain('<app-field');
      expect(html).toContain('for="password-email"');
      expect(html).toContain('id="password-email-error"');
      expect(html).not.toContain('ngskiphydration');

      const errors: string[] = [];

      page.on('pageerror', (error) => errors.push(error.name));

      await page.goto(path);

      await expect(page.locator('app-root')).not.toHaveAttribute('ngh');

      const email = page.locator('#password-email');
      const fieldError = page.locator('#password-email-error');

      await expect(fieldError).toBeHidden();

      await email.fill('invalid-example');

      await email.blur();

      await expect(fieldError).toBeVisible();

      await expect(email).toHaveAttribute('aria-describedby', 'password-email-error');

      await expect(email).toHaveAttribute('aria-invalid', 'true');

      await email.fill('synthetic@example.test');

      await email.blur();

      await expect(fieldError).toBeHidden();

      await page.emulateMedia({ reducedMotion: 'reduce' });

      await expect(fieldError).toHaveCSS('transition-property', 'none');

      expect(errors).toEqual([]);
    },
  );
}
