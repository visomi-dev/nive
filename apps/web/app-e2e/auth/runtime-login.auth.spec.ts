import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { workspaceRoot } from '@nx/devkit';

import { beginApproval } from './support/change-confirmation';
import { expect, signup, test, surfacePath } from './support/fixtures';

const cli = join(workspaceRoot, 'dist/apps/cli/runtime/cli.mjs');
const execute = promisify(execFile);

test(
  'approves the local runtime in the browser and revokes it from Sessions',
  { tag: '@runtime' },
  async ({ page, baseURL }) => {
    const email = await signup(page);
    const directory = await mkdtemp(join(tmpdir(), 'nive-auth-runtime-'));
    const resolver = join(workspaceRoot, 'libs/development/testing/src/loopback-origins.cjs');
    const formerVault = new URL(baseURL!);

    formerVault.hostname = 'vault.nive.localhost';
    const env = {
      NIVE_RUNTIME_DIR: directory,
      NIVE_WEB_ORIGIN: formerVault.origin,
      NODE_OPTIONS: `--require=${JSON.stringify(resolver)}`,
    };
    const runtime = spawn(process.execPath, [cli, 'login', '--email', email], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const finished = once(runtime, 'close');
    const status = () => execute(process.execPath, [cli, 'status'], { env, timeout: 15_000 });
    let stdout = '';

    runtime.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));

    try {
      await expect.poll(() => /^Approve at: .+$/m.test(stdout)).toBe(true);

      const code = /^Pairing code: (\d{6})$/m.exec(stdout)?.[1];
      const review = /^Approve at: (.+)$/m.exec(stdout)?.[1];

      expect(Boolean(code && review)).toBe(true);

      await page.goto(review!);

      await expect(
        page.getByText('This lets your AI assistant sign in to your Nive account.', { exact: true }),
      ).toBeVisible();

      await expect(page.getByText('Approve only if you just started this request.', { exact: true })).toBeVisible();

      await beginApproval(page, { email });

      await page.getByLabel('Pairing code', { exact: true }).fill(code!);

      await page.getByRole('button', { name: 'Approve request', exact: true }).click();

      await expect(page.getByText('Your account request is already approved.', { exact: true })).toBeVisible();

      await expect(finished).resolves.toEqual([0, null]);

      await page.reload();

      await expect(page.getByText('Your account request is already approved.', { exact: true })).toBeVisible();

      await expect(page.getByRole('button', { name: 'Approve request', exact: true })).toHaveCount(0);

      await expect(page.getByRole('link', { name: 'Back to your AI assistant', exact: true })).toBeVisible();

      await expect(page.getByText('To try again, get a new code on your computer.', { exact: true })).toHaveCount(0);

      const signedIn = await status();

      expect(signedIn.stdout).toMatch(/^Signed in as [a-f0-9]\*\*\*@example\.test since .+\.$/m);

      await page.goto(surfacePath('app', '/app/en/security/sessions'));

      const card = page.locator('section:has(> dl)').filter({
        has: page.getByText('Nive local runtime', { exact: true }),
      });

      await expect(card).toHaveCount(1);

      await card.getByRole('button', { name: 'End session', exact: true }).click();

      await card.getByRole('button', { name: 'Confirm', exact: true }).click();

      await expect(page.getByText('Nive local runtime', { exact: true })).toHaveCount(0);

      const signedOut = await status();

      expect(signedOut.stdout).toBe('Signed out.\n');

      await expect(stat(join(directory, 'account-session.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      runtime.kill('SIGTERM');

      await finished;

      await rm(directory, { recursive: true, force: true });
    }
  },
);
