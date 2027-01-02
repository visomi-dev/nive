import { mkdir, writeFile } from 'node:fs/promises';

import { openStatementDetails } from './support/import';
import { expectCenteredActionRow } from './support/action-layout';
import { ageDeferredBootstrap, authClientHeaders, expect, saveRecoveryWords, test } from './support/fixtures';
import {
  bootstrapPath,
  confirmShortBackup,
  enterShortPin,
  saveShortExpense,
  saveShortPlan,
  shortSignup,
  useDeferredRecoveryFixture,
} from './support/short-signup';
import { beginMovement, personalTopic, setLedgerDay, vaultSync } from './support/ledger';
import { button, heading, pin } from './support/welcome';

for (const locale of ['en', 'es'] as const) {
  test(
    `finishes the short password sign-up with recovery before the plan in ${locale}`,
    { tag: '@welcome' },
    async ({ page }) => {
      const journey = await shortSignup(page, 'pin', locale);

      await saveShortPlan(page, journey);

      await saveShortExpense(page, journey);

      await expect(page).toHaveURL(`/app/${locale}/home`);
    },
  );
}

test(
  'saves an approved statement as a batch and requires recovery before the next Personal write',
  {
    tag: '@welcome',
  },
  async ({ page }, info) => {
    await useDeferredRecoveryFixture(page);

    const { copy } = await shortSignup(page, 'pin', 'en', false);

    await page.getByRole('button', { name: new RegExp(copy.statement) }).click();

    const statement = [
      'date,kind,amount,currency,note,reference',
      ...Array.from({ length: 11 }, (_, index) => {
        const day = String(index + 1).padStart(2, '0');

        return `2026-12-${day},expense,${index + 1}.50,MXN,Synthetic entry ${day},DEMO-${day}`;
      }),
    ].join('\n');

    const file = info.outputPath('synthetic-statement.csv');

    await mkdir(info.outputDir, { recursive: true });

    await writeFile(file, statement);

    await page.getByLabel('Local file', { exact: true }).setInputFiles(file);

    await button(page, 'Review assigned rows').click();

    const review = page.locator('app-import-review');

    await review.getByRole('combobox', { name: 'Account', exact: true }).selectOption('new');

    await review.getByRole('textbox', { name: 'Account name', exact: true }).fill('Synthetic account');

    await review.getByRole('combobox', { name: 'Currency', exact: true }).first().selectOption('MXN');

    await review.getByRole('textbox', { name: 'Opening amount', exact: true }).fill('0');

    await openStatementDetails(review);

    const categories = review.getByRole('textbox', { name: 'Budget category' });

    await expect(categories).toHaveCount(11);

    const inputs = await categories.all();

    for (const category of inputs) {
      await category.fill('Synthetic spending');
    }

    await button(page, 'Review all').click();

    await button(page, 'Save import').click();

    await expect(heading(page, copy.home)).toBeVisible();

    await expect(page.getByText(copy.blocked, { exact: true })).toBeVisible();

    await page.getByRole('link', { name: 'Personal', exact: true }).click();

    await expect(page.locator('app-personal-index').getByRole('heading', { level: 1 })).toHaveText('Personal');

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await personalTopic(page, 'movements');

    const movements = page.getByRole('list', { name: 'Movement list' });

    await expect(movements.locator('[data-movement-row]')).toHaveCount(11);

    await expect(movements.getByText('Synthetic entry 11', { exact: true })).toBeVisible();

    const section = page.locator('app-personal-movements');
    const submit = async () => {
      const editor = await beginMovement(page, 'Expense');

      await editor.getByText('Change note, account or date', { exact: true }).click();

      await editor.getByLabel('Source account', { exact: true }).selectOption({ label: 'Synthetic account (MXN)' });

      await editor.getByLabel('Amount', { exact: true }).fill('85');

      await editor.getByLabel('Note', { exact: true }).fill('Synthetic after import');

      await editor.getByRole('button', { name: 'Save movement', exact: true }).click();
    };

    await submit();

    await expect(section.getByRole('alert')).toHaveText(copy.blocked);

    await personalTopic(page, 'movements');

    await expect(movements.locator('[data-movement-row]')).toHaveCount(11);

    await button(page, copy.viewWords).click();

    await page.getByLabel(copy.confirmPin, { exact: true }).fill(pin);

    await button(page, copy.viewWords).click();

    await saveRecoveryWords(page);

    await expect(page.getByText('Your vault backup is ready to use.', { exact: true })).toBeVisible();

    await submit();

    await expect(section.getByRole('status')).toHaveText('Movement saved.');

    await personalTopic(page, 'movements');

    await expect(movements.getByText('Synthetic after import', { exact: true })).toBeVisible();

    await expect(movements.locator('[data-movement-row]')).toHaveCount(12);
  },
);

for (const locale of ['en', 'es'] as const) {
  test(
    `offers manual setup and keeps the selected invoice after saving the RFC in ${locale}`,
    { tag: '@welcome' },
    async ({ page }, info) => {
      const journey = await shortSignup(page, 'pin', locale);
      const { copy, take } = journey;
      const english = locale === 'en';

      await page.getByRole('button', { name: new RegExp(copy.assistant) }).click();

      await expect(page.locator('app-agent-setup h1')).toBeFocused();

      await expect(page.locator('app-agent-setup')).toContainText(english ? 'On your computer' : 'En tu computadora');

      await expect(page.locator('app-agent-setup')).toContainText(
        english ? 'Your assistant runs on your computer.' : 'Tu asistente funciona en tu computadora.',
      );

      await take('plan-assistant-phone');

      await button(page, copy.manual).click();

      await expect(heading(page, copy.plan)).toBeFocused();

      await page.getByRole('button', { name: new RegExp(copy.statement) }).click();

      await expect(heading(page, english ? 'Upload your bank statement' : 'Sube tu estado de cuenta')).toBeFocused();

      const file = page.getByLabel(english ? 'Local file' : 'Archivo local', { exact: true });
      const rfc = page.getByLabel(english ? 'Your RFC' : 'Tu RFC', { exact: true });

      await expect(file).toBeVisible();

      await expect(rfc).toHaveCount(0);

      await take('plan-statement');

      const invoice = info.outputPath('synthetic-invoice.xml');

      await mkdir(info.outputDir, { recursive: true });

      await writeFile(
        invoice,
        `<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0" TipoDeComprobante="I"
          MetodoPago="PUE" Total="250.00" Moneda="MXN" Fecha="2026-12-14T12:00:00">
          <c:Emisor Rfc="ZZZ010101Z90"/><c:Receptor Rfc="QQQ010101Q90"/>
          <c:Complemento><t:TimbreFiscalDigital xmlns:t="http://www.sat.gob.mx/TimbreFiscalDigital"
            UUID="bf56ccf0-e809-4df2-b237-6817ac1aee02"/></c:Complemento>
        </c:Comprobante>`,
      );

      await file.setInputFiles(invoice);

      await rfc.fill('ZZZ010101Z90');

      await button(page, english ? 'Save RFC' : 'Guardar RFC').click();

      const review = page.locator('app-import-review');

      await expect(review).toBeVisible();

      await review.getByRole('link', { name: english ? 'Import' : 'Importar', exact: true }).click();

      await expect(
        page.getByText(english ? 'Your RFC was saved.' : 'Guardamos tu RFC.', { exact: true }),
      ).toBeVisible();

      await button(page, english ? 'Return to review' : 'Volver a la revisión').click();

      const approve = review.getByRole('button', {
        name: english ? 'Choose an option' : 'Elige una opción',
        exact: true,
      });

      await expect(approve).toBeDisabled();

      await expect
        .poll(async () => {
          const action = await approve.boundingBox();
          const card = await review.locator('app-import-account').last().boundingBox();

          return action && card ? action.y - card.y - card.height : 0;
        })
        .toBeGreaterThanOrEqual(16);

      await expect(page).toHaveURL(`/app/${locale}/welcome`);

      const returnToPlan = button(page, english ? 'Back to my plan' : 'Volver a mi plan');

      await expectCenteredActionRow(button(page, english ? 'Back' : 'Atrás'), returnToPlan);

      await returnToPlan.click();

      await expect(heading(page, copy.plan)).toBeFocused();

      await saveShortPlan(page, journey);

      await expect(page.locator('[data-vault-recovery-words]')).toHaveCount(0);
    },
  );
}

for (const locale of ['en', 'es'] as const) {
  test(
    `requires recovery after seven days and still displays the Personal budget in ${locale}`,
    { tag: '@welcome' },
    async ({ page }) => {
      await useDeferredRecoveryFixture(page);

      const journey = await shortSignup(page, 'pin', locale);
      const { copy, take } = journey;

      await saveShortPlan(page, journey);

      await ageDeferredBootstrap(journey.email);

      await page.evaluate(() => {
        for (const key of Object.keys(localStorage)) {
          if (key.startsWith('nive:g1:nive:recovery-deferral:')) {
            localStorage.removeItem(key);
          }
        }
      });

      await page.getByRole('link', { name: 'Personal', exact: true }).click();

      await expect(page.getByText(copy.blocked, { exact: true })).toBeVisible();

      await page.getByRole('link', { name: copy.home, exact: true }).first().click();

      await button(page, copy.add).click();

      await page.getByLabel(copy.amount, { exact: true }).fill('85');

      await button(page, copy.save).click();

      await expect(page.getByRole('alert').filter({ hasText: copy.blocked })).toBeAttached();

      await expect(button(page, copy.viewWords)).toBeVisible();

      await button(page, copy.cancel).click();

      await expect(page.getByText(/6,000(?![.\d])/)).toBeVisible();

      await expect(button(page, copy.add)).toBeFocused();

      await expect(page.getByText(/We couldn’t open your vault|No pudimos abrir tu bóveda/)).toHaveCount(0);

      await take('due');
    },
  );
}

test(
  'keeps short expense entry after the signup period and reconciles a committed form ID',
  { tag: '@welcome' },
  async ({ page }) => {
    const journey = await shortSignup(page, 'pin', 'en', false);
    const { copy } = journey;

    await setLedgerDay(page, '2026-12-14');

    await saveShortPlan(page, journey);

    await expect(page.getByText('Left to spend $6,000', { exact: true })).toBeVisible();

    await button(page, copy.add).click();

    const amount = page.getByLabel(copy.amount, { exact: true });

    await amount.fill('30');

    const storageKey = await page.evaluate(() =>
      Object.keys(sessionStorage).find((key) => key.startsWith('nive:g1:nive:quick-expense:'))!,
    );
    const pendingId = () => page.evaluate((key) => sessionStorage.getItem(key), storageKey);

    await button(page, copy.cancel).click();

    await expect(button(page, copy.add)).toBeFocused();

    const idAfterCancel = await pendingId();

    expect(idAfterCancel).toBeNull();

    await button(page, copy.add).click();

    await amount.fill('40');

    await page.getByRole('link', { name: 'More details', exact: true }).click();

    await expect(page).toHaveURL('/app/en/personal/movements');

    await expect(heading(page, 'Movements')).toBeFocused();

    const idAfterNavigation = await pendingId();

    expect(idAfterNavigation).toBeNull();

    await page.setExtraHTTPHeaders(authClientHeaders());

    await page.getByRole('link', { name: copy.home, exact: true }).first().click();

    await button(page, copy.add).click();

    await amount.fill('85,50');

    const committed = await pendingId();

    expect(committed).toBeTruthy();

    await page.locator('#quick-note').fill('Synthetic first expense');

    await button(page, copy.save).click();

    await expect(page.getByText('Left to spend $5,914.50', { exact: true })).toBeVisible();

    await page.evaluate(({ key, requestId }) => sessionStorage.setItem(key, requestId), {
      key: storageKey,
      requestId: committed!,
    });

    await page.getByRole('link', { name: 'Personal', exact: true }).click();

    await page.getByRole('link', { name: copy.home, exact: true }).first().click();

    await setLedgerDay(page, '2026-12-16');

    await expect(page.getByRole('link', { name: 'Make your next budget' })).toBeVisible();

    await button(page, copy.add).click();

    await page.getByLabel(copy.amount, { exact: true }).fill('25');

    await page.locator('#quick-note').fill('Synthetic second expense');

    await button(page, copy.save).click();

    await expect(page.getByText('Synthetic second expense', { exact: true })).toBeVisible();
  },
);

test(
  'resumes words on reload and commits one vault and backup on repeated confirmation',
  { tag: '@welcome' },
  async ({ page }) => {
    const journey = await shortSignup(page, 'pin', 'en', false, async () => {
      const words = page.locator('[data-vault-recovery-words]');

      const bootstraps: string[] = [];
      const scopes = new Set<string>();

      page.on('request', (request) => {
        const path = new URL(request.url()).pathname;

        if (path.endsWith('/devices/request')) {
          scopes.add(path);
        }
      });

      await page.route(bootstrapPath, async (route) => {
        bootstraps.push(route.request().url());

        await route.continue();
      });

      await enterShortPin(page, 'en');

      await expect(words.locator('li')).toHaveCount(12, { timeout: 20_000 });

      await expect(button(page, 'Back')).toHaveCount(0);

      await expect(button(page, 'Sign out')).toBeHidden();

      await page.reload();

      await expect(words).toHaveCount(0);

      await button(page, 'Back').click();

      await expect(heading(page, 'Your plan')).toBeFocused();

      await page.getByRole('button', { name: /Upload my bank statement/ }).click();

      await enterShortPin(page, 'en');

      await expect(words.locator('li')).toHaveCount(12, { timeout: 20_000 });

      await page.getByRole('checkbox', { name: 'I saved all 12 words', exact: true }).check();

      // Scripted clicks skip Playwright's own wait for an enabled button.
      await expect(button(page, 'Confirm vault backup')).toBeEnabled();

      const response = page.waitForResponse((reply) => reply.url().endsWith('/devices/bootstrap'));

      await button(page, 'Confirm vault backup').evaluate((element: HTMLButtonElement) => {
        element.click();
        element.click();
      });

      const committed = await response;
      const result: unknown = await committed.json();

      expect(committed.ok()).toBe(true);
      expect(result).toMatchObject({ epoch: 2 });

      await expect(heading(page, 'Upload your bank statement')).toBeFocused();

      await button(page, 'Back to my plan').click();

      await expect(heading(page, 'Your plan')).toBeFocused();

      expect(bootstraps).toHaveLength(1);
      expect(scopes.size).toBe(1);
    });

    await saveShortPlan(page, journey);

    await page.getByRole('link', { name: 'Menu', exact: true }).click();

    await page.getByRole('link', { name: 'Security', exact: true }).click();

    await expect(page.getByText('Backup ready', { exact: true })).toBeVisible();
  },
);

test('retries a failed setup backup on the same reservation', { tag: '@welcome' }, async ({ page }) => {
  const journey = await shortSignup(page, 'pin', 'en', false, async () => {
    let target = '';

    await page.route(
      bootstrapPath,
      async (route) => {
        target = route.request().url();

        await route.fulfill({ status: 503 });
      },
      { times: 1 },
    );

    await enterShortPin(page, 'en');

    await confirmShortBackup(page, 'en');

    await expect(
      page.getByText('Keep your 12 words until you can check your backup online.', { exact: false }),
    ).toBeVisible();

    await expect(page.locator('[data-vault-recovery-words]')).toHaveCount(0);

    await expect(heading(page, 'Enter your PIN')).toBeFocused();

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    const response = page.waitForResponse((reply) => reply.url() === target);

    await button(page, 'Confirm PIN').click();

    const committed = await response;
    const result: unknown = await committed.json();

    expect(committed.ok()).toBe(true);
    expect(result).toMatchObject({ epoch: 2 });
  });

  await saveShortPlan(page, journey);
});
