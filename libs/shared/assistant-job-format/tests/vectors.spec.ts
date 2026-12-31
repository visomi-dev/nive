import { constants, createCipheriv, createHash, createPrivateKey, hkdfSync, privateDecrypt } from 'node:crypto';

import { chromium } from '@playwright/test';
import { build } from 'vite';
import { expect, test } from 'vitest';

import format from '../fixtures/format-v1.json';
import handoff from '../fixtures/handoff-v1.json';

import { checkVectors } from './vectors';

test('matches the published vectors in Node Web Crypto', async () => {
  await checkVectors(globalThis.crypto);
});

test('independently reproduces HKDF, GCM and the fixed OAEP unwrap with node:crypto', () => {
  const root = Buffer.from(format.rootHex, 'hex');

  for (const vector of [format.document, format.manifest]) {
    const salt = Buffer.from(vector.saltHex, 'hex');
    const nonce = Buffer.from(vector.nonceHex, 'hex');
    const key = Buffer.from(hkdfSync('sha256', root, salt, Buffer.from(vector.info), 32));
    const cipher = createCipheriv('aes-256-gcm', key, nonce);

    cipher.setAAD(Buffer.from(vector.aad));
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(vector.plaintextHex, 'hex')),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    const sealed = Buffer.concat([Buffer.from([1]), salt, nonce, ciphertext]);

    expect(key.toString('hex') === vector.derivedKeyHex).toBe(true);
    expect(ciphertext.toString('hex') === vector.ciphertextAndTagHex).toBe(true);
    expect(sealed.toString('hex') === vector.sealedHex).toBe(true);
    expect(createHash('sha256').update(sealed).digest('base64url') === vector.digest).toBe(true);
  }

  const key = createPrivateKey({
    key: Buffer.from(handoff.receiverPrivatePkcs8, 'base64url'),
    format: 'der',
    type: 'pkcs8',
  });
  const raw = privateDecrypt(
    {
      key,
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
      oaepLabel: Buffer.from(handoff.label),
    },
    Buffer.from(handoff.ciphertext, 'base64url'),
  );

  expect(raw.equals(root)).toBe(true);
});

test('matches the same published vectors in Chromium Web Crypto', async () => {
  const output = await build({
    root: import.meta.dirname,
    configFile: false,
    envFile: false,
    resolve: { tsconfigPaths: true },
    logLevel: 'silent',
    build: { lib: { entry: 'browser-entry.ts', formats: ['es'], fileName: 'fixture' }, write: false },
  });
  const [bundle] = Array.isArray(output) ? output : [output];

  if (!bundle || !('output' in bundle) || bundle.output.length !== 1 || bundle.output[0].type !== 'chunk') {
    throw new Error('Assistant job browser fixture bundle is invalid.');
  }

  const { code } = bundle.output[0];
  const browser = await chromium.launch({ headless: true });

  try {
    const page = await browser.newPage();
    const origin = 'http://127.0.0.1';

    await page.route('**/*', async (route) => {
      switch (route.request().url()) {
        case `${origin}/`:
          return route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><html lang="en"><title>Synthetic job vector test</title><script type="module" src="/fixture.mjs"></script></html>',
          });
        case `${origin}/fixture.mjs`:
          return route.fulfill({ contentType: 'text/javascript', body: code });
        default:
          return route.abort();
      }
    });

    await page.goto(`${origin}/`);

    await page.evaluate(() =>
      (globalThis as typeof globalThis & { checkAssistantJobVectors: () => Promise<void> }).checkAssistantJobVectors(),
    );
  } finally {
    await browser.close();
  }
}, 60_000);
