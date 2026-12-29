import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as hold } from 'node:timers/promises';

import type { Locator, Page } from '@playwright/test';

import {
  authClientHeaders,
  copyAccountPasskey,
  expect,
  logout,
  signInDestination,
  test,
  virtualPasskey,
} from './support/fixtures';
import { saveShortPlan, shortSignup } from './support/short-signup';

const directory = /\/api\/vault\/workspaces[?]/;
const fieldSelector = '[data-opening-field]';
const markSelector = '[data-opening-mark]';

type Box = { x: number; y: number; width: number; height: number };
type FirstPaint = {
  stamp: number;
  mark?: Box;
  visible: boolean;
  mask?: string;
  balanceFontReady: boolean;
  balanceWidth: number;
  bodyOpacity: number;
};
type EntryEvidence = {
  tapped?: number;
  accepted?: number;
  reveal?: number;
  dock?: number;
  focused: number[];
  field?: Element;
  mark?: Element;
  before?: Box;
  carried?: Box;
  paint?: FirstPaint;
  activatedWhileMoving?: boolean;
};

const mobileViewport = { width: 390, height: 844 };

test.use({ viewport: mobileViewport, deviceScaleFactor: 2 });

async function enter(page: Page, colorScheme: 'light' | 'dark', motion: 'reduce' | 'no-preference' = 'no-preference') {
  const viewport = page.viewportSize()!;
  const signup = await shortSignup(page, 'passkey', 'en', false);

  await saveShortPlan(page, signup);

  await page.setViewportSize(viewport);

  await logout(page);

  await page.emulateMedia({ colorScheme, reducedMotion: motion });

  await page.route('**/static/brand/isotype-dark.svg', (route) => route.abort());

  await page.goto(signInDestination('es', undefined, true));

  const entry = page.getByRole('button', { name: 'Entrar', exact: true });

  await expect(entry).toBeEnabled();

  await page.evaluate(
    ({ field, mark, showTap }) => {
      const view = window as Window & { entryEvidence?: EntryEvidence };
      const evidence: EntryEvidence = { focused: [] };
      const selector = '.passkey-entry-button';
      let firstPaintRequested = false;
      const box = (target: string): Box | undefined => {
        const element = view.document.querySelector(target);

        if (!element) {
          return undefined;
        }

        const { x, y, width, height } = element.getBoundingClientRect();

        return { x, y, width, height };
      };

      view.entryEvidence = evidence;
      document.addEventListener(
        'click',
        ({ target, clientX, clientY }) => {
          if (target instanceof Element && target.closest(selector)) {
            evidence.tapped ??= Date.now();

            if (showTap) {
              const ring = document.createElement('span');

              Object.assign(ring.style, {
                position: 'fixed',
                left: `${clientX - 14}px`,
                top: `${clientY - 14}px`,
                width: '28px',
                height: '28px',
                border: '3px solid #fff',
                borderRadius: '50%',
                boxShadow: '0 0 0 2px #173f30',
                pointerEvents: 'none',
                zIndex: '100',
              });
              document.body.appendChild(ring);
              const animation = ring.animate(
                [
                  { opacity: 1, transform: 'scale(.85)' },
                  { opacity: 0, transform: 'scale(1.35)' },
                ],
                { duration: 240, easing: 'ease-out' },
              );

              void animation.finished.then(() => ring.remove());
            }
          }

          if (target instanceof Element && target.closest('app-home .home-body button')) {
            evidence.activatedWhileMoving = Boolean(
              document
                .querySelector(field)
                ?.getAnimations()
                .some(({ playState }) => playState === 'running'),
            );
          }
        },
        { capture: true },
      );
      document.addEventListener('focusin', ({ target }) => {
        if (target instanceof HTMLElement && target.matches('app-home .home-field h1')) {
          evidence.focused.push(Date.now());
        }
      });

      const sampleFirstPaint = () => {
        const header = document.querySelector('app-shell:not(.vault-return-hidden) app-home [data-home-view] header');

        if (!evidence.accepted || !header || firstPaintRequested) {
          return;
        }

        // Sample as soon as Home is exposed, even if its mark has not appeared yet.
        firstPaintRequested = true;

        requestAnimationFrame(() => {
          const homeMark = header.querySelector(mark);
          const path = homeMark?.querySelector('path');
          const balance = header.querySelector('.home-balance strong');
          const range = document.createRange();
          const paint = path && getComputedStyle(path);
          const body = document.querySelector('app-home .home-body')!;
          const bodyStyle = getComputedStyle(body);
          const animatedBody =
            bodyStyle.display === 'contents' ? getComputedStyle(body.querySelector('.home-actions')!) : bodyStyle;

          if (balance) {
            range.selectNodeContents(balance);
          }

          evidence.paint = {
            stamp: Date.now(),
            mark: box(`app-home .home-field ${mark}`),
            visible: paint?.visibility === 'visible' && paint.fill === 'rgb(214, 245, 160)',
            mask: homeMark ? getComputedStyle(homeMark).maskImage : undefined,
            balanceFontReady: document.fonts.check('800 1rem Manrope'),
            balanceWidth: balance ? range.getBoundingClientRect().width : 0,
            bodyOpacity: Number(animatedBody.opacity),
          };
        });
      };

      const watch = new MutationObserver(() => {
        const carried = box(`app-home-opening-layer ${selector}`);

        if (!evidence.accepted && document.body.textContent?.includes('Entrando…')) {
          evidence.accepted = Date.now();
          evidence.before = box(`app-combined-ceremony ${selector}`);
        }

        if (carried && !evidence.carried) {
          evidence.carried = carried;
        }

        const background = document.querySelector(field);
        const brand = document.querySelector(mark);

        if (background && brand && !background.classList.contains('docked') && !evidence.reveal) {
          evidence.reveal = Date.now();
          evidence.field = background;
          evidence.mark = brand;
        }

        if (background?.classList.contains('docked') && !evidence.dock && brand) {
          evidence.dock = Date.now();
        }

        if (!carried) {
          sampleFirstPaint();
        }
      });

      watch.observe(document.body, { attributes: true, childList: true, subtree: true, characterData: true });
    },
    { field: fieldSelector, mark: markSelector, showTap: Boolean(process.env['ENTRY_EVIDENCE_DIR']) },
  );

  return entry;
}

async function record(page: Page, name: string) {
  const output = process.env['ENTRY_EVIDENCE_DIR'];

  if (!output) {
    return () => Promise.resolve();
  }

  const frames: { data: Buffer; stamp: number }[] = [];
  let recording = true;
  let captureError: Error | undefined;

  const capture = async () => {
    const start = Date.now();
    const data = await page.screenshot({ type: 'jpeg', quality: 94, scale: 'device', timeout: 5000 });

    frames.push({ data, stamp: (start + Date.now()) / 2 });
  };

  await capture();

  const capturing = (async () => {
    while (recording) {
      await capture();
    }
  })().catch((cause: unknown) => {
    captureError = new Error('The device-scale capture failed.', { cause });
  });

  // These stills are display time in the recording only.
  await hold(1050);

  return async () => {
    await hold(1530);

    const end = Date.now();

    recording = false;

    await capturing;

    if (captureError) {
      throw captureError;
    }

    const path = join(output, 'video-source', name);

    await mkdir(path, { recursive: true });

    const timing = await page.evaluate(() => {
      const { entryEvidence } = window as unknown as Window & { entryEvidence: EntryEvidence };
      const { tapped, accepted, reveal, dock, focused, before, carried, paint } = entryEvidence;
      const header = document.querySelector('app-home .home-field');

      return {
        tapped,
        accepted,
        reveal,
        dock,
        focused,
        before,
        carried,
        paint,
        headerHeight: header?.getBoundingClientRect().height,
      };
    });

    const timestamps: number[] = [];

    for (const { data, stamp } of frames) {
      timestamps.push(stamp);

      await writeFile(join(path, `${timestamps.length}.jpg`), data);
    }

    await writeFile(join(path, 'timing.json'), JSON.stringify({ end, ...timing, timestamps }, null, 2));
  };
}

async function expectFirstHomePaint(page: Page, slow: boolean): Promise<void> {
  const heading = page.getByRole('heading', { name: 'Inicio', exact: true });

  await expect(heading).toBeFocused();

  const snapshot = () =>
    page.evaluate(
      ({ field, mark }) => {
        const evidence = (window as unknown as Window & { entryEvidence: EntryEvidence }).entryEvidence;

        return {
          paint: evidence.paint,
          before: evidence.before,
          carried: evidence.carried,
          revealed: Boolean(evidence.reveal),
          sameField: evidence.field === document.querySelector(field),
          sameMark: evidence.mark === document.querySelector(mark),
          focused: evidence.focused.length,
        };
      },
      { field: fieldSelector, mark: markSelector },
    );

  await expect
    .poll(async () => {
      const result = await snapshot();

      return result.paint?.visible;
    })
    .toBe(true);

  const { paint, before, carried, revealed, sameField, sameMark, focused } = await snapshot();

  expect(paint?.mask).toBe('none');
  expect(paint?.balanceFontReady).toBe(true);
  expect(before).toBeDefined();
  expect(carried).toEqual(before);
  expect(focused).toBe(1);
  expect(revealed).toBe(slow);

  expect(paint?.bodyOpacity).toBe(slow ? 0 : 1);
  expect(sameField).toBe(slow);
  expect(sameMark).toBe(slow);
  expect(paint?.mark?.width).toBeGreaterThanOrEqual(32);
  expect(paint?.mark?.height).toBeGreaterThanOrEqual(32);

  const width = await page.locator('app-home .home-balance strong').evaluate((element) => {
    const range = document.createRange();

    range.selectNodeContents(element);

    return range.getBoundingClientRect().width;
  });

  expect(paint?.balanceWidth).toBe(width);
}

async function holdDirectory(page: Page) {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route(directory, async (route) => {
    await wait;

    await route.continue().catch(() => undefined);
  });

  return release;
}

async function expectLoaderMark(page: Page) {
  const mark = page.locator(markSelector);

  await expect(mark).toBeVisible();

  await expect(mark).toHaveCSS('opacity', '1');
}

async function clickMovingButton(button: Locator) {
  const bounds = await button.boundingBox();

  if (!bounds) {
    throw new Error('The expense button has no box during the Home motion.');
  }

  // Locator clicks wait for a moving element to settle.
  await button.page().mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
}

const expenseActivations = {
  click: clickMovingButton,
  Enter: (button: Locator) => button.press('Enter'),
};

test.describe('opening Home with a passkey', { tag: ['@sign-in', '@vault-unlock'] }, () => {
  for (const [colorScheme, slowViewport] of [
    ['light', { width: 1366, height: 768 }],
    ['dark', mobileViewport],
  ] as const) {
    test(`paints the mark and balance on the first frame of a fast ${colorScheme} entry`, async ({
      page,
      browserName,
    }) => {
      // eslint-disable-next-line playwright/no-skipped-test
      test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn PRF');

      const button = await enter(page, colorScheme);

      // Observe the idle preload without asking the browser to load the font from the test.
      await expect
        .poll(() =>
          page.evaluate(() =>
            [...document.fonts].some(
              (font) => font.family === 'Manrope' && font.weight === '800' && font.status === 'loaded',
            ),
          ),
        )
        .toBe(true);

      const finish = await record(page, `fast-${colorScheme}`);

      try {
        await button.click();

        await expectFirstHomePaint(page, false);
      } finally {
        await finish();
      }
    });

    test(`moves the same forest and mark into Home after a slow ${colorScheme} entry`, async ({
      page,
      browserName,
    }) => {
      // eslint-disable-next-line playwright/no-skipped-test
      test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn PRF');

      await page.setViewportSize(slowViewport);

      const button = await enter(page, colorScheme);
      const release = await holdDirectory(page);
      const finish = await record(page, `slow-${colorScheme}`);

      try {
        await button.click();

        await expect(page.locator('app-home-opening-layer app-passkey-entry h1')).toHaveText('Entra a Nive');

        await expectLoaderMark(page);

        release();

        await expectFirstHomePaint(page, true);

        await expect
          .poll(() =>
            page
              .locator('app-home')
              .evaluate((home) =>
                home.getAnimations({ subtree: true }).every(({ playState }) => playState !== 'running'),
              ),
          )
          .toBe(true);
      } finally {
        release();

        await finish();
      }
    });
  }

  for (const [activation, activate] of Object.entries(expenseActivations)) {
    test(`opens the expense form with ${activation} while Home is moving`, async ({ page, browserName }) => {
      // eslint-disable-next-line playwright/no-skipped-test
      test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn PRF');

      const entry = await enter(page, 'light');
      const release = await holdDirectory(page);
      const add = page.getByRole('button', { name: 'Agregar gasto', exact: true });

      try {
        await entry.click();

        await expectLoaderMark(page);

        release();

        await expect(add).toBeEnabled();

        await activate(add);

        await expect(page.locator('#quick-amount')).toBeFocused();

        const { activatedWhileMoving } = await page.evaluate(
          () => (window as unknown as Window & { entryEvidence: EntryEvidence }).entryEvidence,
        );

        expect(activatedWhileMoving).toBe(true);
      } finally {
        release();
      }
    });
  }

  test('removes the covering elements and offers retry when a slow opening fails', async ({ page, browserName }) => {
    // eslint-disable-next-line playwright/no-skipped-test
    test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn PRF');

    const button = await enter(page, 'dark', 'reduce');
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });

    await page.route(directory, async (route) => {
      await wait;

      await route.fulfill({ status: 503 }).catch(() => undefined);
    });

    try {
      await button.click();

      await expect(page.locator(markSelector)).toBeVisible();

      await expect(page.locator(fieldSelector)).toHaveCSS('animation-name', 'none');
    } finally {
      release();
    }

    await expect(page.locator(fieldSelector)).toHaveCount(0);

    await expect(page.locator(markSelector)).toHaveCount(0);

    await expect(page.getByRole('button', { name: 'Volver a cargar', exact: true })).toBeVisible();
  });

  test('offers the existing connection choices on a device with no local vault', async ({
    browser,
    page,
    browserName,
  }) => {
    // eslint-disable-next-line playwright/no-skipped-test
    test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn PRF');

    const signup = await shortSignup(page, 'passkey', 'en', false);

    await saveShortPlan(page, signup);

    const fresh = await browser.newContext({ extraHTTPHeaders: authClientHeaders() });

    try {
      const device = await fresh.newPage();
      const keys = await virtualPasskey(device);

      await copyAccountPasskey(signup.keys!, keys);

      await device.goto(signInDestination());

      await device.getByRole('button', { name: 'Sign in', exact: true }).click();

      await expect(device.getByRole('link', { name: 'Connect with another device' })).toBeVisible();

      await expect(device.locator(fieldSelector)).toHaveCount(0);

      await expect(device.locator(markSelector)).toHaveCount(0);
    } finally {
      await fresh.close();
    }
  });
});
