import { expect, test, type Response } from '@playwright/test';

import { initialScriptBudget } from './support/performance';
import { selectTheme } from './support/theme';

test.describe('contact links without JavaScript', () => {
  test.use({ javaScriptEnabled: false });

  for (const locale of ['en', 'es']) {
    test(`renders the ${locale} contact address in built HTML`, { tag: '@site-pages' }, async ({ page }) => {
      const address = 'hi@gonive.com';
      const mailto = `mailto:${address}`;
      const label = locale === 'es' ? `Escríbenos a ${address}` : `Email us at ${address}`;
      const main = page.getByRole('main');
      const footer = page.getByRole('contentinfo');
      const privacyContact = main.getByRole('region', {
        name: locale === 'es' ? 'Contacto de privacidad' : 'Privacy contact',
      });
      const routes = [
        { path: '', scope: footer, name: label, count: 1 },
        { path: 'help/', scope: main, name: label, count: 1 },
        { path: 'privacy/', scope: privacyContact, name: label, count: 2 },
        { path: 'terms/', scope: main, name: address, count: 2 },
      ];

      for (const { path, scope, name, count } of routes) {
        const response = await page.goto(`/${locale}/${path}`);
        const contact = scope.getByRole('link', { name, exact: true });

        await expect(contact).toBeVisible();

        await expect(contact).toHaveText(name);

        await expect(contact).toHaveAttribute('href', mailto);

        if (count === 2) {
          await expect(footer.getByRole('link', { name: label, exact: true })).toHaveAttribute('href', mailto);
        }

        const html = await response?.text();

        expect(html?.split(`href="${mailto}"`)).toHaveLength(count + 1);
        expect(
          html?.match(/<!--email_off-->\s*<a\b[^>]*href="mailto:hi@gonive\.com"[^>]*>[^<]+<\/a>\s*<!--\/email_off-->/g),
        ).toHaveLength(count);
      }

      const terms = await main.textContent();

      expect(terms?.match(/\[PENDING: [^\]]+\]/g)).toEqual([
        '[PENDING: legal entity]',
        '[PENDING: effective date]',
        '[PENDING: notice process and timing]',
        '[PENDING: liability limits]',
        '[PENDING: termination and account closure process]',
        '[PENDING: jurisdiction]',
        '[PENDING: legal entity]',
      ]);

      await expect(main.getByRole('paragraph').last()).toHaveText(
        locale === 'es'
          ? 'Estos términos se rigen por la ley de [PENDING: jurisdiction], sin perjuicio de las protecciones obligatorias que te correspondan. Si tienes preguntas sobre el servicio o estos términos, comunícate con [PENDING: legal entity] en hi@gonive.com.'
          : 'These terms are governed by the law of [PENDING: jurisdiction], subject to any mandatory protections that apply to you. For questions about the service or these terms, contact [PENDING: legal entity] at hi@gonive.com.',
      );
    });
  }
});

for (const locale of ['en', 'es']) {
  for (const width of [360, 1024, 1440]) {
    test(
      `the ${locale} website opens registration in the mounted app at ${width}px`,
      { tag: '@site-pages' },
      async ({ page, baseURL }) => {
        await page.setViewportSize({ width, height: 900 });

        await page.goto(`/${locale}/`);

        const header = page.locator('[data-site-header]');
        const label = locale === 'en' ? 'Create my account' : 'Crear mi cuenta';
        const link = header.getByRole('link', { name: label, exact: true });

        await expect(link).toHaveAttribute('href', `/app/${locale}/passkey/sign-up`);

        if (width >= 640) {
          const signIn = header.getByRole('link', { name: locale === 'en' ? 'Sign in' : 'Entrar', exact: true });

          await expect(signIn).toHaveAttribute('href', `/app/${locale}/passkey/sign-in`);
        }

        await link.click();

        await expect(page).toHaveURL(new URL(`/app/${locale}/passkey/sign-up`, baseURL).href);

        await expect(page.locator('html')).toHaveAttribute('lang', locale === 'en' ? 'en-US' : 'es');

        await expect(page.locator('[data-theme-switcher]')).toBeEnabled();
      },
    );
  }

  test(`public ${locale} pages render complete HTML through Express`, { tag: '@site-pages' }, async ({ request }) => {
    for (const suffix of ['', 'help/', 'architecture/', 'docs/', 'foundations/', 'ui/', 'privacy/', 'terms/']) {
      const response = await request.get(`/${locale}/${suffix}`);
      const html = await response.text();

      expect(response.status()).toBe(200);
      expect(html).toContain(`<html lang="${locale}"`);
      expect(html.match(/<main /g)).toHaveLength(1);
      expect(html.match(/<h1[ >]/g)).toHaveLength(1);
      expect(html).toContain('property="og:description"');
      expect(html).toContain('rel="icon"');
      expect(html).not.toContain('astro-island');
      expect(html).not.toContain('ng-version');
      expect(response.headers()['content-security-policy']).not.toContain('unsafe-inline');
    }
  });

  test(`the ${locale} footer links to both localized legal documents`, { tag: '@site-pages' }, async ({ page }) => {
    await page.goto(`/${locale}/`);

    const footer = page.getByRole('contentinfo');

    await expect(footer.getByRole('img', { name: 'Nive', exact: true })).toBeVisible();

    const agentNotice =
      locale === 'es'
        ? 'Tu asistente ve lo que le compartes, y su proveedor lo trata con sus propias reglas. Los gastos del día a día los puede registrar sin preguntarte.'
        : 'Your assistant can see what you share. Its provider handles that data under its own rules. Your assistant can record everyday expenses without asking.';

    await expect(page.getByText(agentNotice, { exact: true })).toHaveCount(1);

    const documents = [
      {
        path: 'privacy',
        label: locale === 'es' ? 'Privacidad' : 'Privacy',
        title: locale === 'es' ? 'Política de Privacidad' : 'Privacy Policy',
        content:
          locale === 'es'
            ? 'Vemos el correo de tu cuenta y los correos de las personas que invitas a un hogar.'
            : 'We see your account email and the email addresses of people you invite to a household.',
      },
      {
        path: 'terms',
        label: locale === 'es' ? 'Términos' : 'Terms',
        title: locale === 'es' ? 'Términos y Condiciones' : 'Terms and Conditions',
        content:
          locale === 'es'
            ? 'Nuestros servidores guardan esos datos cifrados y no tienen las llaves para abrirlos.'
            : 'Our servers store those records encrypted and don’t have the keys to open them.',
      },
    ];

    for (const { path, label, title, content } of documents) {
      await page.goto(`/${locale}/`);

      const link = footer.getByRole('link', { name: label, exact: true });

      await expect(link).toHaveAttribute('href', `/${locale}/${path}/`);

      await link.click();

      const main = page.getByRole('main');

      await expect(main.getByRole('heading', { level: 1, name: title, exact: true })).toBeVisible();

      await expect(main.getByText(content, { exact: false })).toBeVisible();

      const sectionCount = await main.getByRole('heading', { level: 2 }).count();

      expect(sectionCount).toBeGreaterThan(1);

      await expect(main.getByRole('heading', { level: 3 })).toHaveCount(0);

      if (path === 'privacy') {
        const hosting = main.getByRole('region', {
          name: locale === 'es' ? 'Registros de acceso de Railway' : 'Railway request logs',
        });

        await expect(hosting).toBeVisible();

        const paragraphs =
          locale === 'es'
            ? [
                /dirección IP, el navegador que usas \(User-Agent\) y la fecha y hora de la solicitud/,
                'Railway guarda estos registros durante 90 días para operar y proteger el servicio. No se pueden borrar antes.',
                'Estos registros son independientes de la telemetría de Nive. Railway los guarda aunque desactives el envío.',
                /Los registros no incluyen el contenido de tu bóveda\. Los datos de tu bóveda viajan cifrados/,
              ]
            : [
                /IP address, your browser \(User-Agent\), and the date and time of the request/,
                'Railway keeps these logs for 90 days to operate and protect the service. The logs can’t be deleted sooner.',
                'These logs are separate from Nive’s telemetry. Railway records them even if you turn off sharing.',
                /The logs don’t include the contents of your vault\. Your vault data travels encrypted/,
              ];

        await expect(hosting.getByRole('paragraph')).toHaveText(paragraphs);
      }
    }
  });

  test(
    `the ${locale} homepage keeps theme, language and error reporting scripts small`,
    { tag: '@site-pages' },
    async ({ page }) => {
      const scripts: Promise<number>[] = [];
      const errors: string[] = [];

      const recordScriptSize = (resource: Response) => {
        if (resource.request().resourceType() === 'script') {
          scripts.push(resource.body().then((body) => body.length));
        }
      };

      page.on('pageerror', (error) => errors.push(error.message));
      page.on('response', recordScriptSize);

      await page.goto(`/${locale}/`);

      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      page.off('response', recordScriptSize);

      const sizes = await Promise.all(scripts);

      expect(sizes).toHaveLength(2);
      expect(sizes.reduce((total, size) => total + size, 0)).toBeLessThan(initialScriptBudget);
      expect(errors).toEqual([]);

      const switcher = page.getByRole('button', { name: locale === 'en' ? 'Dark theme' : 'Tema oscuro', exact: true });

      await expect(switcher).toBeEnabled();

      await expect(switcher).toHaveAttribute('aria-pressed', 'false');

      await switcher.focus();

      await page.keyboard.press('Space');

      await expect(switcher).toHaveAttribute('aria-pressed', 'true');

      await expect(page.locator('html')).toHaveClass('dark');

      await page.reload();

      await expect(switcher).toHaveAttribute('aria-pressed', 'true');

      await switcher.focus();

      await page.keyboard.press('Enter');

      await expect(switcher).toHaveAttribute('aria-pressed', 'false');

      await expect(page.locator('html')).toHaveClass('');

      expect(errors).toEqual([]);
    },
  );
}

test(
  'mobile navigation and locale changes work without JavaScript',
  { tag: '@site-pages' },
  async ({ browser }, info) => {
    const context = await browser.newContext({
      javaScriptEnabled: false,
      viewport: { width: 360, height: 800 },
      reducedMotion: 'reduce',
      baseURL: info.project.use.baseURL,
    });

    try {
      const page = await context.newPage();

      await page.goto('/es/');

      await page.keyboard.press('Tab');

      await expect(page.getByRole('link', { name: 'Ir al contenido' })).toBeFocused();

      await page.keyboard.press('Enter');

      await expect(page.getByRole('main')).toBeFocused();

      const navigation = page.getByRole('navigation', { name: 'Navegación principal' });
      const howItWorks = navigation.getByRole('link', { name: 'Cómo empiezas' });

      await howItWorks.focus();

      await page.keyboard.press('Enter');

      await expect(page).toHaveURL(/\/es\/#how-it-works$/);

      const language = page.getByRole('navigation', { name: 'Idioma', exact: true });
      const english = language.getByRole('link', { name: 'English', exact: true });

      await expect(page.locator('html')).toHaveAttribute('lang', 'es');

      await expect(language.getByRole('link')).toHaveCount(1);

      await expect(english).toHaveAttribute('hreflang', 'en');

      await english.focus();

      await page.keyboard.press('Enter');

      await expect(page).toHaveURL(/\/en\/$/);

      await expect(page.locator('html')).toHaveAttribute('lang', 'en');

      await expect(
        page
          .getByRole('navigation', { name: 'Language', exact: true })
          .getByRole('link', { name: 'Español', exact: true }),
      ).toHaveAttribute('hreflang', 'es');

      await expect(page.getByRole('heading', { level: 1 })).toHaveText(
        'Decide where your money goes before it runs out.',
      );

      await page.goto('/es/');

      const question = page.getByText('¿Nive se conecta a mi banco?', { exact: true });

      await question.click();

      await expect(question.locator('..')).toHaveAttribute('open', '');

      await expect(question.locator('..')).toContainText('Por ahora no leemos PDF.');
    } finally {
      await context.close();
    }
  },
);

test(
  'public navigation points to real routes and anchor targets',
  { tag: '@site-pages' },
  async ({ page, request }) => {
    const paths = new Set<string>();

    for (const route of ['/es/', '/es/help/', '/es/docs/', '/es/architecture/', '/es/foundations/', '/es/ui/']) {
      await page.goto(route);

      const destinations = await page
        .locator('a[href]')
        .evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''));

      for (const destination of destinations) {
        if (destination.startsWith('/es/') || destination.startsWith('/en/')) {
          paths.add(destination.split('#')[0]);
        }

        if (destination.startsWith('#')) {
          await expect(page.locator(`[id="${destination.slice(1)}"]`)).toHaveCount(1);
        }
      }
    }

    for (const path of paths) {
      const response = await request.get(path);

      expect(response.status(), path).toBe(200);
    }
  },
);

for (const locale of ['en', 'es']) {
  for (const width of [320, 375, 393, 430, 1280]) {
    for (const theme of ['light', 'dark'] as const) {
      test(
        `the ${locale} homepage header fits and follows keyboard order at ${width}px in ${theme}`,
        { tag: '@site-pages' },
        async ({ page }) => {
          await page.setViewportSize({ width, height: 900 });

          await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });

          await page.goto(`/${locale}/`);

          const header = page.getByRole('banner');
          const controls = header.getByRole('link').or(header.getByRole('button'));
          const heading = page.getByRole('heading', { level: 1 });
          const brand = header.getByRole('link', { name: 'Nive', exact: true });
          const logo = brand.locator('img:visible');

          await expect(brand).toHaveText('');

          await expect(logo).toHaveCount(1);

          await expect(logo).toHaveAttribute('src', theme === 'dark' ? /\/logotype-dark\./ : /\/logotype\./);

          await expect(header.getByRole('button')).toHaveAttribute('aria-pressed', String(theme === 'dark'));

          await expect(header.getByRole('button')).toBeEnabled();

          await page.evaluate(() => document.fonts.ready);

          const { left, tracking, viewportWidth, scrollWidth } = await heading.evaluate((element) => {
            const { letterSpacing, fontSize } = getComputedStyle(element);

            return {
              left: element.getBoundingClientRect().left,
              tracking: parseFloat(letterSpacing) / parseFloat(fontSize),
              viewportWidth: innerWidth,
              scrollWidth: document.documentElement.scrollWidth,
            };
          });

          expect(viewportWidth).toBe(width);
          expect(scrollWidth).toBe(viewportWidth);

          if (width < 1280) {
            expect(tracking).toBeGreaterThanOrEqual(-0.03);
            expect(tracking).toBeLessThanOrEqual(-0.02);
          } else {
            expect(tracking).toBeCloseTo(-0.055, 3);
          }

          await expect(controls).toHaveCount(8);

          const boxes = await controls.evaluateAll((elements) =>
            elements.map((element) => {
              const { x, right, top, width: targetWidth, height } = element.getBoundingClientRect();

              return { x, right, centerY: top + height / 2, width: targetWidth, height };
            }),
          );

          let rowCount = 0;
          let rowCenter = -Infinity;
          let previousRight = 0;

          for (const box of boxes) {
            expect(box.right).toBeLessThanOrEqual(viewportWidth - left + 1);

            if (box.centerY > rowCenter + 1) {
              expect(Math.abs(box.x - left)).toBeLessThanOrEqual(1);
              rowCenter = box.centerY;
              rowCount += 1;
            } else {
              expect(box.centerY).toBeGreaterThanOrEqual(rowCenter - 1);
              expect(box.x).toBeGreaterThanOrEqual(previousRight - 1);
            }

            previousRight = box.right;

            if (width < 1280) {
              expect(box.width).toBeGreaterThanOrEqual(44);
              expect(box.height).toBeGreaterThanOrEqual(44);
            }
          }

          if (width >= 375 && width <= 430) {
            expect(rowCount).toBe(2);
          }

          await page.keyboard.press('Tab');

          await expect(
            page.getByRole('link', { name: locale === 'es' ? 'Ir al contenido' : 'Skip to content' }),
          ).toBeFocused();

          const targets = await controls.all();

          for (const control of targets) {
            const unfocusedOutline = await control.evaluate((element) => getComputedStyle(element).outlineColor);

            await page.keyboard.press('Tab');

            await expect(control).toBeFocused();

            await expect(control).toHaveCSS('outline-style', 'solid');

            await expect(control).toHaveCSS('outline-width', '2px');

            await expect(control).not.toHaveCSS('outline-color', unfocusedOutline);
          }
        },
      );
    }
  }
}

for (const width of [320, 360, 768, 1440]) {
  for (const theme of ['light', 'dark']) {
    test(`public website at ${width}px in ${theme}`, { tag: '@site-pages' }, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 900 });

      await page.emulateMedia({ reducedMotion: 'reduce' });

      for (const route of ['', 'help/', 'architecture/', 'docs/']) {
        await page.goto(`/es/${route}`);

        await selectTheme(page, theme);

        await expect(page.locator('html')).toHaveClass(theme === 'dark' ? 'dark' : '');

        await page.evaluate(() => document.fonts.ready);

        const fits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

        expect(fits, route).toBe(true);

        await expect(page.getByRole('main')).toHaveCount(1);

        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

        const suffix = route.replaceAll('/', '') || 'home';

        await page.screenshot({ path: info.outputPath(`${suffix}-viewport.png`), animations: 'disabled' });

        await page.screenshot({ path: info.outputPath(`${suffix}-full.png`), fullPage: true, animations: 'disabled' });
      }
    });
  }
}

test('the privacy section retains readable contrast in both themes', { tag: '@site-pages' }, async ({ page }) => {
  await page.goto('/en/');

  for (const theme of ['light', 'dark']) {
    await selectTheme(page, theme);

    const ratios = await page.locator('[aria-labelledby=privacy-title]').evaluate((section) => {
      const canvas = document.createElement('canvas');

      canvas.width = 1;
      canvas.height = 1;
      const context = canvas.getContext('2d');

      if (!context) {
        throw new Error('Canvas context unavailable');
      }

      const luminance = (color: string) => {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        const rgb = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);

        return rgb
          .map((channel) => channel / 255)
          .map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
          .reduce((total, channel, index) => total + channel * [0.2126, 0.7152, 0.0722][index], 0);
      };
      const background = luminance(getComputedStyle(section).backgroundColor);

      return [...section.querySelectorAll('h2, h3, p, a')].map((element) => {
        const foreground = luminance(getComputedStyle(element).color);

        return (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05);
      });
    });

    expect(ratios.length).toBeGreaterThan(0);
    expect(ratios.every((ratio) => ratio >= 4.5)).toBe(true);
  }
});

test(
  'the legacy English help URL and localized social cards remain available',
  { tag: '@site-pages' },
  async ({ page, request, baseURL }) => {
    const publicOrigin = new URL(baseURL!).origin;
    const homepage = await request.get('/', { maxRedirects: 0 });

    expect(homepage.status()).toBe(302);
    expect(homepage.headers()['location']).toBe('/es/');

    await page.goto('/docs/');

    await expect(page.locator('html')).toHaveAttribute('lang', 'en');

    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Get started with Nive');

    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', `${publicOrigin}/en/help/`);

    const iconPath = await page.locator('link[rel="icon"][type="image/svg+xml"]').first().getAttribute('href');
    const legacyIcon = await request.get('/favicon.svg');
    const icon = await request.get(iconPath!);
    const legacySvg = await legacyIcon.text();
    const sharedSvg = await icon.text();

    expect(legacyIcon.ok()).toBe(true);
    expect(legacyIcon.headers()['content-type']).toContain('image/svg+xml');
    expect(sharedSvg).toMatch(/^<svg\b/);
    expect(sharedSvg).toContain('viewBox="0 0 96 96"');
    expect(legacySvg).toBe(sharedSvg);

    const manifestPath = await page.locator('link[rel="manifest"]').getAttribute('href');
    const manifestResponse = await request.get(manifestPath!);
    const manifest = await manifestResponse.json();

    expect(manifestResponse.ok()).toBe(true);
    expect(manifestResponse.headers()['content-type']).toContain('application/manifest+json');
    expect(manifest).toMatchObject({ name: 'Nive', display: 'browser' });

    await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute('sizes', '180x180');

    for (const { locale, title, description, alt } of [
      {
        locale: 'es',
        title: 'Nive: presupuesto por quincena, semana o mes',
        description:
          'Arma gratis tu presupuesto por quincena, semana o mes, ve cuánto te queda en cada categoría y haz un plan para tus deudas y tu ahorro. Sin dar la contraseña de tu banco.',
        alt: 'Nive: Decide a dónde va tu dinero antes de que se acabe. Una quincena de ejemplo en pesos mexicanos se reparte entre gastos, deudas y ahorro.',
      },
      {
        locale: 'en',
        title: 'Nive: budget by paycheck, week or month',
        description:
          'Make a free weekly, twice-monthly or monthly budget. See what’s left in each category and make a plan for debt and savings without sharing your bank password.',
        alt: 'Nive: Decide where your money goes before it runs out. An example paycheck in Mexican pesos is split between spending, debt and savings.',
      },
    ]) {
      await page.goto(`/${locale}/`);

      const asset = `/images/seo/${locale}/home.png`;

      await expect(page).toHaveTitle(title);

      await expect(page.locator('meta[name="description"]')).toHaveAttribute('content', description);

      await expect(page.locator('meta[property="og:image"]')).toHaveAttribute('content', publicOrigin + asset);

      await expect(page.locator('meta[property="og:image:alt"]')).toHaveAttribute('content', alt);

      await expect(page.locator('meta[name="twitter:image:alt"]')).toHaveAttribute('content', alt);

      const response = await request.get(asset);

      expect(response.ok()).toBe(true);
      expect(response.headers()['content-type']).toContain('image/png');

      await page.goto(`/social-image-previews/${locale}/home.html`);

      const preview = page.getByRole('img', { name: alt });

      await expect(preview).toBeVisible();

      const dimensions = await preview.evaluate((node: HTMLImageElement) => [node.naturalWidth, node.naturalHeight]);

      expect(dimensions).toEqual([1200, 630]);
    }
  },
);

test(
  'the Spanish hero fits on the first mobile screen and the guide has eight steps',
  { tag: '@site-pages' },
  async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });

    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });

    await page.goto('/es/');

    const main = page.getByRole('main');

    await expect(main.getByText('Gastos, deudas y ahorro en un plan')).toBeInViewport({ ratio: 1 });

    await expect(main.getByRole('heading', { level: 1 })).toBeInViewport({ ratio: 1 });

    await expect(main.getByText(/^Reparte tu quincena/)).toBeInViewport({ ratio: 1 });

    await expect(main.getByRole('link', { name: 'Hacer mi plan gratis' }).first()).toBeInViewport({ ratio: 1 });

    const example = main.getByRole('figure', { name: /Ejemplo ilustrativo/ });

    await expect(example).toBeInViewport();

    await expect(example).toContainText(/Gastos\s*\$14,000/);

    await expect(example).toContainText(/Deudas\s*\$6,500/);

    await expect(example).toContainText(/Ahorro\s*\$3,500/);

    await page.getByRole('link', { name: 'Guía para empezar' }).click();

    await expect(page.getByRole('main').getByRole('listitem')).toHaveCount(8);
  },
);
