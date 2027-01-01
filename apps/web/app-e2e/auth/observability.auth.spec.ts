import {
  syntheticFailureTraceId,
  syntheticHouseholdFailureTraceId,
  syntheticTraceMarker,
} from '@visomi-stack/dev-testing';

import { expect, setAccountRole, signup, test, surfacePath } from './support/fixtures';

const api = '/api/admin/observability';
const pagePath = '/app/en/admin/observability';
const menuPath = '/app/en/menu';
const area = { tag: '@observability' };

test('shows private telemetry to an admin in the desktop and mobile shell', area, async ({ page, request }, info) => {
  const intake = await request.post('/api/telemetry/runtime', {
    data: { name: 'accounts list', outcome: 'success', durationMs: 32 },
  });

  expect(intake.status()).toBe(202);
  expect(intake.headers()['cache-control']).toBe('no-store');

  await page.emulateMedia({ colorScheme: 'light' });

  await page.setViewportSize({ width: 1280, height: 900 });

  const email = await signup(page);

  await setAccountRole(email, 'admin');

  await page.goto(surfacePath('vault', menuPath));

  await expect(page.getByRole('heading', { name: 'Menu', exact: true, level: 1 })).toBeVisible();

  await page.getByRole('main').getByRole('link', { name: 'Observability', exact: true }).click();

  await expect(page).toHaveURL(surfacePath('app', pagePath));

  // Load the page from the account area so earlier Menu requests cannot reach the check below.
  await page.goto(surfacePath('app', '/app/en/account'));

  await expect(page.locator('app-shell.account-shell')).toBeVisible();

  const outgoingPaths: string[] = [];
  const trackRequest = (outgoing: { url: () => string }) => {
    outgoingPaths.push(new URL(outgoing.url()).pathname);
  };

  page.on('request', trackRequest);

  let releaseSnapshot!: () => void;
  const snapshotGate = new Promise<void>((resolve) => {
    releaseSnapshot = resolve;
  });

  await page.route(
    `**${api}?**`,
    async (route) => {
      await snapshotGate;

      await route.continue();
    },
    { times: 1 },
  );

  const heading = page.getByRole('heading', { name: 'Observability', exact: true, level: 1 });
  const example = page.getByRole('button', { name: 'Run check', exact: true });
  const readLayout = async () => {
    await page.evaluate(() => document.fonts.ready);

    await page.getByRole('main').evaluate((main) => main.scrollTo({ top: 0, behavior: 'instant' }));

    return Promise.all([heading.boundingBox(), example.boundingBox()]);
  };
  let loadingLayout: Awaited<ReturnType<typeof heading.boundingBox>>[];

  try {
    await page.goto(surfacePath('app', pagePath));

    await expect(page).toHaveURL(surfacePath('app', pagePath));

    await expect(heading).toBeVisible();

    const skeleton = page.locator('[data-dashboard-skeleton]');
    const placeholder = skeleton.locator('[appUI="skeleton"]').first();

    await expect(placeholder).toBeVisible();

    await expect(placeholder).toHaveCSS('animation-name', /pulse/);

    await page.emulateMedia({ reducedMotion: 'reduce' });

    await expect(placeholder).toHaveCSS('animation-name', 'none');

    const layout = await readLayout();

    loadingLayout = layout;
  } finally {
    releaseSnapshot();
  }

  const operation = page.getByRole('row', { name: /observability\.example/ });

  await expect(operation.getByRole('cell', { name: '50%', exact: true })).toBeVisible();

  await expect(operation).toHaveCSS('display', 'table-row');

  expect(outgoingPaths.filter((path) => path.startsWith('/api/vault/'))).toEqual([]);
  page.off('request', trackRequest);

  const loadedLayout = await readLayout();

  expect(loadedLayout).toEqual(loadingLayout);

  const desktopNav = page.locator('app-sidebar').getByRole('navigation', { name: 'Primary navigation' });
  const mobileNav = page.locator('nav[appUI="navbar"]');
  const topbar = page.locator('header[app-topbar]');
  const collapse = topbar.getByRole('button', { name: 'Collapse sidebar' });

  await expect(desktopNav.getByRole('link')).toHaveText(['Home', 'Personal', 'Household', 'Menu', 'Observability']);

  await expect(desktopNav.getByRole('link', { name: 'Observability' })).toHaveAttribute('aria-current', 'page');

  await expect(mobileNav).toBeHidden();

  await expect(topbar.getByRole('navigation', { name: 'Language' })).toBeVisible();

  await expect(topbar.getByRole('button', { name: 'Dark theme' })).toBeVisible();

  await collapse.click();

  const expand = topbar.getByRole('button', { name: 'Expand sidebar' });

  await expect(expand).toHaveAttribute('aria-expanded', 'false');

  await expect(expand).toBeFocused();

  await expand.click();

  await expect(collapse).toHaveAttribute('aria-expanded', 'true');

  const chartGrid = page.locator('[data-observability-chart-grid]').first();

  // The grid gets its final width after the sidebar opens again.
  await expect
    .poll(() => chartGrid.evaluate((grid) => getComputedStyle(grid).gridTemplateColumns.split(' ').length))
    .toBe(3);

  await expect(
    page.getByRole('table', { name: 'Operations and flows' }).getByRole('columnheader', { name: 'Not found' }),
  ).toBeAttached();

  await expect(operation.getByRole('cell', { name: '20', exact: true })).toBeVisible();

  await expect(operation.getByRole('cell', { name: '100', exact: true })).toBeVisible();

  const general = page.getByRole('region', { name: 'Operations and flows', exact: true });

  await expect(general.getByRole('row', { name: /telemetry_example/ })).toBeVisible();

  const failures = page.getByRole('region', { name: 'Recent failures' });

  const exampleFailure = failures.getByRole('listitem').filter({ hasText: 'observability.example' });

  await expect(exampleFailure).toContainText('Rejected');

  await expect(exampleFailure).toContainText('1 occurrence');

  await expect(failures).toContainText('telemetry_example');

  await expect(exampleFailure.getByRole('group', { name: 'Trace ID' }).locator('code')).toHaveText(
    syntheticFailureTraceId,
  );

  const household = page.getByRole('region', { name: 'Household operations', exact: true });
  const invite = household.getByRole('row', { name: /household\.invite\.create/ });

  await expect(invite.getByRole('cell', { name: '2', exact: true })).toBeVisible();

  await expect(invite.getByRole('cell', { name: '50%', exact: true })).toBeVisible();

  await expect(invite.getByRole('cell', { name: '20', exact: true })).toBeVisible();

  await expect(invite.getByRole('cell', { name: '100', exact: true })).toBeVisible();

  const householdFailures = household.getByRole('region', { name: 'Recent household failures' });

  await expect(householdFailures).toContainText('household.invite.create');

  await expect(householdFailures).toContainText('Rejected');

  const householdFailure = householdFailures.getByRole('listitem').filter({ hasText: 'household.invite.create' });

  const householdTrace = householdFailure.getByRole('group', { name: 'Trace ID' }).locator('code');

  await expect(householdTrace).toHaveText(syntheticHouseholdFailureTraceId);

  await expect(failures).not.toContainText('household.invite.create');

  const product = page.getByRole('region', { name: 'Nive browser flows', exact: true });
  const goal = product.getByRole('row', { name: /onboarding\.goal/ });

  await expect(goal.getByRole('cell', { name: '50%', exact: true })).toBeVisible();

  await expect(product.getByRole('row', { name: /telemetry_example/ })).toHaveCount(0);

  await expect(goal.getByRole('cell', { name: '121', exact: true })).toHaveCount(2);

  const productFailures = product.getByRole('region', { name: 'Recent Nive browser flow failures' });

  await expect(productFailures).toContainText('onboarding.goal');

  const usage = page.getByRole('region', { name: 'Product usage', exact: true });

  for (const event of ['opened', 'finished']) {
    await expect(usage.getByRole('row', { name: new RegExp(`onboarding\\.${event}`) })).toContainText('1');
  }

  const agent = page.getByRole('region', { name: 'Runtime and MCP', exact: true });
  const command = agent.getByRole('row', { name: /accounts list/ });

  await expect(command.getByRole('cell', { name: '50%', exact: true })).toBeVisible();

  await expect(command.getByRole('cell', { name: '121', exact: true })).toHaveCount(2);

  const agentFailures = agent.getByRole('region', { name: 'Recent runtime and MCP failures' });

  await expect(agentFailures).toContainText('accounts list');

  await expect(
    agentFailures
      .getByRole('listitem')
      .filter({ hasText: 'accounts list' })
      .getByRole('group', { name: 'Trace ID' })
      .locator('code'),
  ).toHaveText('6'.repeat(32));

  await expect(
    productFailures
      .getByRole('listitem')
      .filter({ hasText: 'onboarding.goal' })
      .getByRole('group', { name: 'Trace ID' })
      .locator('code'),
  ).toHaveText('2'.repeat(32));

  const main = page.getByRole('main');
  const visibleTraceIds = await main.getByText(/^[a-f0-9]{32}$/).allTextContents();

  expect(visibleTraceIds.sort()).toEqual(
    [syntheticFailureTraceId, syntheticHouseholdFailureTraceId, '2'.repeat(32), '6'.repeat(32), 'd'.repeat(32)].sort(),
  );

  await expect(main).not.toContainText(syntheticTraceMarker);

  const charts = page.getByRole('region', { name: 'Backend charts', exact: true });

  await expect(charts.getByRole('img', { name: 'Household Volume' })).toBeVisible();

  await charts
    .getByRole('region', { name: 'Household', exact: true })
    .getByText('View chart data by bucket (UTC)')
    .click();

  const bucketTable = charts.getByRole('table', { name: /Household View chart data by bucket/ });

  await expect(bucketTable.getByRole('row')).toHaveCount(13);

  await page.getByLabel('Time window').selectOption('1h');

  await page.getByLabel('Feature', { exact: true }).selectOption('household');

  await page.getByLabel('Operation', { exact: true }).selectOption('household.invite.create');

  const filterRows = await page
    .locator('[data-observability-filters] select')
    .evaluateAll((selects) => selects.map((select) => select.getBoundingClientRect().top));

  expect(filterRows).toHaveLength(3);
  expect(new Set(filterRows).size).toBe(1);

  await expect(invite).toBeVisible();

  await expect(operation).toHaveCount(0);

  await page.getByLabel('Feature', { exact: true }).selectOption('');

  await expect(operation).toBeVisible();

  await page.setViewportSize({ width: 1280, height: 900 });

  await householdFailure.screenshot({
    path: info.outputPath('observability-failure-desktop.png'),
    animations: 'disabled',
  });

  await product.evaluate((section) => section.scrollIntoView({ block: 'start' }));

  await usage.scrollIntoViewIfNeeded();

  await expect(usage).toBeInViewport();

  await page.screenshot({ path: info.outputPath('observability-product.png'), animations: 'disabled' });

  const attempts: string[] = [];

  page.on('request', (outgoing) => {
    if (outgoing.url().includes('/telemetry/activity')) {
      attempts.push(outgoing.url());
    }
  });

  let finishExample!: () => void;
  const exampleResponse = new Promise<void>((resolve) => {
    finishExample = resolve;
  });

  await page.route(
    `**${api}/example`,
    async (route) => {
      await exampleResponse;

      await route.continue();
    },
    { times: 1 },
  );

  try {
    await example.focus();

    await example.press('Enter');

    await expect(example).toHaveAttribute('aria-busy', 'true');

    await expect(example).toBeFocused();

    await expect(page.locator('button[aria-busy="true"]')).toHaveCount(1);
  } finally {
    finishExample();
  }

  await expect(page.getByText('The server handled the test request.', { exact: true })).toBeVisible();

  expect(attempts).toEqual([]);

  await page.setViewportSize({ width: 320, height: 844 });

  await expect(desktopNav).toBeHidden();

  await expect(topbar.getByRole('button', { name: 'Collapse sidebar' })).toBeHidden();

  await expect(topbar.getByRole('navigation', { name: 'Language' })).toBeVisible();

  await expect(mobileNav.getByRole('link')).toHaveText(['Home', 'Personal', 'Household', 'Menu']);

  await expect(mobileNav.getByRole('link', { name: 'Menu' })).toHaveAttribute('aria-current', 'page');

  await expect(operation).toHaveCSS('display', 'grid');

  await expect(operation.locator('[data-slot="label"]').first()).toBeVisible();

  const mobileWidth = await page.evaluate(() => document.documentElement.scrollWidth);

  expect(mobileWidth).toBe(320);

  await expect.poll(() => main.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);

  await expect(householdTrace).toHaveCSS('user-select', 'all');

  // Hit the first line even when the trace ID wraps.
  await householdTrace.click({ position: { x: 3, y: 6 } });

  const selectedTraceId = await page.evaluate(() => getSelection()?.toString());

  expect(selectedTraceId).toBe(syntheticHouseholdFailureTraceId);

  await page.evaluate(() => getSelection()?.removeAllRanges());

  await householdFailure.screenshot({
    path: info.outputPath('observability-failure-320px.png'),
    animations: 'disabled',
  });

  await page.emulateMedia({ colorScheme: 'dark' });

  const rendered = await page.goto(surfacePath('app', '/app/es/admin/observability'));

  expect(rendered?.headers()['cache-control']).toBe('private, no-store, no-transform');

  await expect(page.getByRole('heading', { name: 'Observabilidad', exact: true, level: 1 })).toBeVisible();

  await expect(page.locator('app-root')).toHaveClass(/\bdark\b/);

  await expect(page.getByRole('table', { name: 'Operaciones y flujos' })).toBeVisible();

  const householdTable = page.getByRole('table', { name: 'Operaciones del hogar' });

  await expect(householdTable).toBeVisible();

  await expect(householdTable.getByRole('columnheader', { name: 'Tasa de fallas' })).toBeAttached();

  await expect(householdTable.getByRole('columnheader', { name: 'No encontrado' })).toBeAttached();

  const localizedFailures = page.getByRole('region', { name: 'Fallas recientes del hogar' });

  await expect(localizedFailures).toContainText('1 ocurrencia');

  await expect(localizedFailures.getByRole('group', { name: 'ID de traza' }).locator('code')).toHaveText(
    syntheticHouseholdFailureTraceId,
  );

  const width = await page.evaluate(() => document.documentElement.scrollWidth);

  expect(width).toBe(320);

  await page.getByRole('button', { name: 'Hacer la comprobación', exact: true }).click();

  await expect(page.getByText('El servidor procesó la solicitud de prueba.', { exact: true })).toBeVisible();

  expect(attempts).toEqual([]);

  await expect(mobileNav.getByRole('link', { name: 'Menú', exact: true })).toHaveAttribute('aria-current', 'page');

  await page.setViewportSize({ width: 1280, height: 900 });

  await expect(page.locator('app-sidebar').getByRole('link', { name: 'Observabilidad', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  );
});

test('hides the route from regular users and denies access after revocation', area, async ({ page }) => {
  const email = await signup(page);

  await page.goto(surfacePath('vault', menuPath));

  await expect(page.getByRole('heading', { name: 'Menu', exact: true, level: 1 })).toBeVisible();

  await expect(page.getByRole('main').getByRole('link', { name: 'Observability', exact: true })).toHaveCount(0);

  await page.goto(surfacePath('app', '/app/en/account'));

  await expect(page.locator('app-account')).toBeVisible();

  const denied = await page.request.get(surfacePath('app', api));

  expect(denied.status()).toBe(403);
  expect(denied.headers()['cache-control']).toBe('private, no-store');
  const rendered = await page.goto(surfacePath('app', pagePath));

  expect(rendered?.status()).toBe(404);
  expect(rendered?.headers()['cache-control']).toBe('private, no-store, no-transform');

  await expect(page.getByRole('heading', { name: 'Page not found', exact: true })).toBeVisible();

  await setAccountRole(email, 'admin');

  await page.reload();

  await expect(page.getByRole('heading', { name: 'Recent failures', exact: true })).toBeVisible();

  await setAccountRole(email, 'user');

  await page.getByRole('button', { name: 'Refresh', exact: true }).click();

  await expect(
    page.getByText('Access to observability is restricted to administrators.', { exact: true }),
  ).toBeVisible();

  await expect(page.getByRole('heading', { name: 'Recent failures', exact: true })).toHaveCount(0);

  await expect(page.getByRole('link', { name: 'Observability', exact: true })).toHaveCount(0);
});
