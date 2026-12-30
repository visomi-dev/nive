import { expect, test } from './support/fixtures';
import { saveShortPlan, shortSignup } from './support/short-signup';
import { button } from './support/welcome';

test(
  'aligns the four desktop sections with a compact sidebar in both themes',
  { tag: ['@shell', '@personal', '@household'] },
  async ({ page }) => {
    test.slow();

    const journey = await shortSignup(page, 'pin', 'es', false);

    await saveShortPlan(page, journey);

    const add = button(page, journey.copy.add);

    await add.click();

    await page.getByLabel(journey.copy.amount, { exact: true }).fill('123456789012.34');

    await page.locator('#quick-note').fill('Compra de materiales para el mantenimiento de la casa');

    await button(page, journey.copy.save).click();

    await expect(add).toBeFocused();

    await page.setViewportSize({ width: 1440, height: 900 });

    const sidebar = page.locator('app-sidebar');

    await sidebar.getByRole('button', { expanded: true }).click();

    await expect(sidebar.getByRole('button', { expanded: false })).toBeVisible();

    const main = page.getByRole('main');
    const widths = [1024, 1280, 1440, 1920, 2560];
    const field = main.locator('.home-field');
    const recent = main.getByRole('region', { name: 'Últimos gastos' });
    const amount = main.locator('.home-balance strong');

    await expect(amount).toContainText('123,456,783,012.34');

    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });

      const fieldBounds = await field.boundingBox();
      const recentBounds = await recent.boundingBox();
      const amountOverflow = await amount.evaluate((element) => element.scrollWidth - element.clientWidth);

      expect(recentBounds!.x).toBeGreaterThan(fieldBounds!.x + fieldBounds!.width);
      expect(recentBounds!.y).toBeCloseTo(fieldBounds!.y, 0);
      expect(amountOverflow).toBeLessThanOrEqual(1);
    }

    const edges = widths.map(() => [] as number[]);
    const sections = [
      { name: journey.copy.home, anchor: '.home-field', card: '.home-recent .workspace-list-card' },
      {
        name: 'Personal',
        anchor: '[data-personal-field]',
        card: '[aria-labelledby="personal-recent-heading"] .workspace-list-card',
      },
      { name: 'Hogar', anchor: 'h1', card: '.workspace-empty' },
      { name: 'Menú', anchor: 'h1', card: '.workspace-card-grid a' },
    ];

    for (const section of sections) {
      await sidebar.getByRole('link', { name: section.name, exact: true }).click();

      const anchor = main.locator(section.anchor);
      const card = main.locator(section.card).first();

      await expect(anchor).toBeVisible();

      await expect(card).toBeVisible();

      for (const [index, width] of widths.entries()) {
        await page.setViewportSize({ width, height: 900 });

        const bounds = await anchor.boundingBox();
        const overflow = await main.evaluate((element) => element.scrollWidth - element.clientWidth);

        edges[index].push(bounds!.x);

        expect(overflow).toBeLessThanOrEqual(1);
      }

      const surfaces = [];

      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });

        await expect(page.locator('html')).toHaveCSS('color-scheme', colorScheme);

        const surface = await card.evaluate((element) => getComputedStyle(element).backgroundColor);
        const canvas = await page
          .locator('[data-slot="shell-panel"]')
          .evaluate((panel) => getComputedStyle(panel).backgroundColor);

        expect(surface).not.toBe(canvas);
        expect(surface).not.toBe('rgba(0, 0, 0, 0)');
        surfaces.push(surface);
      }

      expect(surfaces[0]).not.toBe(surfaces[1]);
    }

    for (const [index, positions] of edges.entries()) {
      expect(Math.max(...positions) - Math.min(...positions), `left edge at ${widths[index]}px`).toBeLessThan(1);
    }

    await sidebar.getByRole('link', { name: 'Personal', exact: true }).click();

    const personalField = main.locator('[data-personal-field]');
    const personalRecent = main.getByRole('region', { name: 'Últimos movimientos', exact: true });

    await expect(personalRecent).toBeVisible();

    const personalFieldBounds = await personalField.boundingBox();
    const personalRecentBounds = await personalRecent.boundingBox();

    expect(personalRecentBounds!.x).toBeGreaterThan(personalFieldBounds!.x + personalFieldBounds!.width);
    expect(personalRecentBounds!.y).toBeCloseTo(personalFieldBounds!.y, 0);

    await sidebar.getByRole('link', { name: 'Menú', exact: true }).click();

    const menu = main.locator('.workspace-card-grid');
    const firstCard = await menu.getByRole('link').first().boundingBox();
    const lastCard = menu.getByRole('listitem').last();

    await expect(lastCard.getByRole('button', { name: 'Cerrar sesión', exact: true })).toBeVisible();

    const signOutCard = await lastCard.boundingBox();

    expect(signOutCard!.width).toBeCloseTo(firstCard!.width, 0);

    // A 1280px window at 200% browser zoom has a 640 CSS pixel viewport.
    await page.setViewportSize({ width: 640, height: 450 });

    await expect(
      page.getByRole('navigation', { name: 'Navegación principal' }).getByRole('link', { name: 'Menú' }),
    ).toBeVisible();

    const overflowAtZoom = await main.evaluate((element) => element.scrollWidth - element.clientWidth);

    expect(overflowAtZoom).toBeLessThanOrEqual(1);
  },
);
