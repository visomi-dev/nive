import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import brand from '../../assets/brand/public.json' with { type: 'json' };

const origin = new URL(process.argv[2]);
const vaultOrigin = new URL(process.argv[3]);
const authOrigin = new URL(process.argv[4]);
const apexOrigin = process.argv[5] && new URL(process.argv[5]);
const accountOrigin = process.argv[6] && new URL(process.argv[6]);
const jsonContentType = /^application\/json(?:\s*;|$)/i;

async function request(path, { method = 'GET', check = 'gateway route', target = origin } = {}) {
  const url = new URL(path, target);
  const response = await fetch(url, { method, redirect: 'manual', signal: AbortSignal.timeout(10000) }).catch(
    (error) => {
      const reason = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'request failed';

      throw new Error(`Transport failure during ${check} (${method}): ${reason} before an HTTP response.`);
    },
  );

  if (response.status >= 500) {
    throw new Error(`HTTP ${response.status} during ${check} (${method}). Response source unconfirmed.`);
  }

  return response;
}

async function readJson(response, check) {
  assert.ok(jsonContentType.test(response.headers.get('content-type') ?? ''), `${check} must return JSON`);

  return response.json().catch((error) => {
    const reason = error instanceof SyntaxError ? 'invalid JSON' : 'transport failure while reading the response';

    throw new Error(`${check}: ${reason}.`);
  });
}

const redirect = await request('/');

assert.equal(redirect.status, 302);
assert.equal(new URL(redirect.headers.get('location'), origin).pathname, '/es/');
const foreignApi = await request('/api/auth/sessions', { target: vaultOrigin });

assert.equal(foreignApi.status, 404);

if (accountOrigin) {
  const account = await request('/en/account', { target: accountOrigin });

  assert.equal(account.status, 302);
  assert.equal(new URL(account.headers.get('location'), accountOrigin).origin, authOrigin.origin);
  assert.match(account.headers.get('content-security-policy'), /connect-src 'self'/);

  const foreignVault = await request('/api/vault/policy', { target: accountOrigin });

  assert.equal(foreignVault.status, 404);
}

for (const locale of ['en', 'es']) {
  const response = await request(`/${locale}/`);

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(response.headers.get('content-security-policy'), /script-src 'self'/);
  const html = await response.text();

  assert.ok(html.includes(`<html lang="${locale}"`));
  const stylesheet = html.match(/href="([^"]+\.css)"/);

  assert.ok(stylesheet, 'Compiled stylesheet must be linked');
  const asset = await request(new URL(stylesheet[1], response.url));

  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type'), /text\/css/);
}

async function vaultEntry(locale) {
  const chain = [
    new URL(`/${locale}/`, vaultOrigin),
    new URL(`/${locale}/auth/sign-in`, authOrigin),
    new URL(`/${locale}/passkey/sign-in`, vaultOrigin),
  ];
  const visited = new Set();

  for (const [index, url] of chain.entries()) {
    visited.add(url.href);
    const response = await request(url, { check: 'vault entry redirect chain' });
    const location = response.headers.get('location');
    const next = location && new URL(location, url).href;

    assert.ok(!visited.has(next), `Vault entry redirect loop from ${url.href} to ${next}`);
    const expected = chain[index + 1];

    if (!expected) {
      assert.equal(location, null);
      assert.equal(response.status, 200);

      return response;
    }

    assert.equal(response.status, 302);
    assert.equal(next, expected.href);
  }
}

for (const locale of ['en', 'es']) {
  const entry = await vaultEntry(locale);
  const chooser = await request(`/${locale}/auth/sign-in/other`, { target: authOrigin });
  const signUpRedirect = await request(`/${locale}/auth/sign-up`, { target: authOrigin });
  const signup = new URL(`/${locale}/passkey/sign-up`, vaultOrigin);

  assert.equal(signUpRedirect.status, 302);
  assert.equal(new URL(signUpRedirect.headers.get('location'), authOrigin).href, signup.href);

  const signupEntry = await request(signup);
  const missingVault = await request(`/${locale}/missing`, { target: vaultOrigin });
  const documents = [
    [entry, 'vault', 200],
    [signupEntry, 'vault', 200],
    [chooser, 'auth', 200],
    [missingVault, 'vault', 404],
  ];

  if (accountOrigin) {
    const handoff = await request(`/handoff/return?lang=${locale}`, { target: accountOrigin });
    const missingApp = await request(`/${locale}/missing`, { target: accountOrigin });

    documents.push([handoff, 'app', 200, 'handoff'], [missingApp, 'app', 404]);
  }

  const angularScripts = new Map();

  for (const [response, surface, status, documentType] of documents) {
    const html = await response.text();

    assert.equal(response.status, status);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.ok(!html.includes('__VISOMI_CSP_NONCE__'));
    const handoff = documentType === 'handoff';
    const nonce = html.match(handoff ? /<script nonce="([^"]+)"/ : /ngcspnonce="([^"]+)"/i)?.[1];

    if (handoff) {
      assert.ok(html.includes(`<html lang="${locale}"`));
      assert.ok(html.includes(`<meta name="auth-origin" content="${authOrigin.origin}">`));
      assert.ok(html.includes(`<meta name="handoff-target" content="${surface}">`));
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    } else {
      assert.ok(html.includes('<app-root'));
      assert.ok(html.includes(`<meta name="web-surface" content="${surface}">`));
    }

    assert.ok(nonce);
    assert.ok(response.headers.get('content-security-policy').includes(`'nonce-${nonce}'`));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const stylesheet = html.match(/href="([^"]+\.css)"/);

    assert.ok(stylesheet);
    assert.ok(!html.includes('<base '));
    assert.match(response.headers.get('content-security-policy'), /connect-src 'self'/);
    const asset = await request(new URL(stylesheet[1], response.url));

    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), /text\/css/);
    const main = html.match(
      handoff ? /<script\b[^>]*\bsrc="(\/handoff\/entry\.js)"/ : /<script\b[^>]*\bsrc="([^"]*\/main-[^"]+\.js)"/,
    )?.[1];

    assert.ok(main, 'Document entry point must be linked');

    if (!handoff) {
      assert.equal(main, angularScripts.get(surface) ?? main);
      angularScripts.set(surface, main);
    }

    const script = await request(new URL(main, response.url));

    assert.equal(script.status, 200);
    assert.match(script.headers.get('content-type'), /(?:javascript|ecmascript)/);
  }

  assert.equal(new Set(angularScripts.values()).size, accountOrigin ? 3 : 2);
}

const missingApi = await request('/api/missing', { target: vaultOrigin });

assert.equal(missingApi.status, 404);
const missingApiBody = await readJson(missingApi, 'missing API route');

assert.deepEqual(missingApiBody, { error: 'not_found' });
const missingApplication = await request('/en/missing', { target: vaultOrigin });
const missingApplicationHtml = await missingApplication.text();

assert.equal(missingApplication.status, 404);
assert.match(missingApplication.headers.get('content-type'), /text\/html/);
assert.ok(missingApplicationHtml.includes('<app-root'));
assert.ok(missingApplicationHtml.includes('Page not found'));

for (const file of brand.files) {
  const path = `/static/brand/${file}`;
  const response = await request(path);
  const body = await response.arrayBuffer();
  const bytes = Buffer.from(body);
  const expected = await readFile(new URL(`../../assets/brand/${file}`, import.meta.url));

  assert.equal(response.status, 200);
  let contentType = /application\/(?:x-pem-file|x-x509-ca-cert|octet-stream)/;

  if (file.endsWith('.png')) {
    contentType = /image\/png/;
  } else if (file.endsWith('.svg')) {
    contentType = /image\/svg\+xml/;
  }

  assert.match(response.headers.get('content-type'), contentType);
  assert.match(response.headers.get('cache-control'), /max-age=31536000/);
  assert.match(response.headers.get('cache-control'), /immutable/);
  assert.equal(response.headers.get('cross-origin-resource-policy'), 'cross-origin');
  assert.equal(response.headers.get('set-cookie'), null);
  assert.ok(bytes.equals(expected), 'The published asset must match the versioned source');
  const head = await request(path, { method: 'HEAD', check: 'brand asset' });

  assert.equal(head.status, 200);
  const headBody = await head.arrayBuffer();

  assert.equal(headBody.byteLength, 0);
}

for (const path of [
  '/static',
  '/static/brand/',
  '/static/missing.png',
  '/static/.env',
  '/static/%2e%2e%2fpackage.json',
  '/STATIC/missing.png',
]) {
  const response = await request(path, { check: 'static route boundary' });

  assert.equal(response.status, 404);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('set-cookie'), null);
  const body = await readJson(response, 'static route boundary');

  assert.deepEqual(body, { error: 'not_found' });
}

const marker = 'SYNTHETIC_PRIVATE_QUERY';
const malformedStatic = await request(`/static/%zz?private=${marker}`, { check: 'malformed static path' });

assert.equal(malformedStatic.status, 400, 'Malformed static path must return HTTP 400.');
const malformedIsJson = jsonContentType.test(malformedStatic.headers.get('content-type') ?? '');
const malformedBody = await (malformedIsJson ? malformedStatic.clone() : malformedStatic).text();

assert.ok(!malformedBody.includes(marker), 'Malformed static path response must omit the synthetic query marker.');

if (malformedIsJson) {
  assert.equal(malformedStatic.headers.get('cache-control'), 'no-store');
  const body = await readJson(malformedStatic, 'malformed static path');

  assert.deepEqual(body, { error: 'request_invalid' });

  if (malformedStatic.headers.get('x-nive-path-guard') === 'rejected') {
    console.log('Malformed static path: rejection confirmed by the edge path guard.');
  }
} else {
  assert.equal(malformedStatic.headers.get('server'), 'cloudflare', 'Non-JSON HTTP 400 must come from Cloudflare.');
  console.log('Cloudflare rejected the malformed static path before it reached the origin.');
}

const vaultTelemetry = await request('/telemetry/config', { target: vaultOrigin });

assert.equal(vaultTelemetry.status, 404);

if (apexOrigin) {
  const response = await request('/en/', { target: apexOrigin });

  assert.equal(response.status, 301);
  assert.equal(response.headers.get('location'), new URL('/en/', origin).href);
}

console.log('Gateway, localized Angular and Astro SSR, static assets, and route boundaries verified.');
