import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import brand from '../../assets/brand/public.json' with { type: 'json' };

const origin = new URL(process.argv[2]);
const vaultOrigin = new URL(process.argv[3]);
const authOrigin = new URL(process.argv[4]);
const apexOrigin = process.argv[5] && new URL(process.argv[5]);
const accountOrigin = process.argv[6] && new URL(process.argv[6]);
const jsonContentType = /^application\/json(?:\s*;|$)/i;

async function request(path, { method = 'GET', check = 'gateway route', target = origin, headers } = {}) {
  const url = new URL(path, target);
  const response = await fetch(url, { method, headers, redirect: 'manual', signal: AbortSignal.timeout(10000) }).catch(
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

const sitemap = await request('/sitemap.xml', { check: 'public sitemap' });

assert.equal(sitemap.status, 200);
assert.equal(sitemap.headers.get('content-type'), 'application/xml; charset=utf-8');

const sitemapText = await sitemap.text();

assert.match(sitemapText, /<urlset\b/);

const robots = await request('/robots.txt', { check: 'public robots.txt' });

assert.equal(robots.status, 200);
assert.match(robots.headers.get('content-type'), /^text\/plain(?:\s*;|$)/i);

const robotsText = await robots.text();

assert.deepEqual(robotsText.trimEnd().split(/\r?\n/), [
  'User-agent: *',
  'Disallow: /app',
  `Sitemap: ${new URL('/sitemap.xml', origin).href}`,
]);

const foreignApi = await request('/api/auth/sessions', { target: vaultOrigin });

assert.equal(foreignApi.status, 404);

for (const former of [authOrigin, accountOrigin, vaultOrigin].filter(Boolean)) {
  const account = await request('/en/account?via=menu', { target: former });

  assert.equal(account.status, 302);
  assert.equal(account.headers.get('location'), new URL('/app/en/account?via=menu', origin).href);
  const missing = await request('/en/missing', { target: former });

  assert.equal(missing.status, 404);
  const mutation = await request('/en/account', { target: former, method: 'POST' });

  assert.equal(mutation.status, 404);
  const worker = await request('/en/ngsw-worker.js', { target: former });

  assert.equal(worker.status, 200);
  const script = await worker.text();

  assert.match(script, /self.registration.unregister/);
}

const crossedApi = await request('/api/auth/session', { target: vaultOrigin, headers: { origin: origin.origin } });

assert.equal(crossedApi.status, 403);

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

for (const locale of ['en', 'es']) {
  const scripts = new Set();

  for (const path of ['passkey/sign-in', 'passkey/sign-up', 'auth/sign-in/other', 'missing']) {
    // The edge only edits pages for requests that look like browser navigation.
    const response = await request(`/app/${locale}/${path}`, {
      headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0' },
    });
    const html = await response.text();
    const policy = response.headers.get('content-security-policy');

    assert.equal(response.status, path === 'missing' ? 404 : 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.equal(response.headers.get('x-robots-tag'), 'noindex');
    assert.equal(response.headers.get('cache-control'), 'no-store, no-transform');
    assert.doesNotMatch(html, /<script\b[^>]*\bsrc="(?!\/app\/)/i, 'The app must only load its own scripts.');
    assert.ok(!html.includes('__VISOMI_CSP_NONCE__'));
    assert.ok(html.includes('<app-root'));
    assert.ok(!html.includes('<base '));
    assert.ok(!html.includes('/_astro/'));
    assert.match(policy, /connect-src 'self'/);
    assert.match(policy, /frame-ancestors 'none'/);
    assert.doesNotMatch(policy, /accounts\.google\.com| 'unsafe-inline'| 'unsafe-eval'/);
    const nonce = html.match(/ngcspnonce="([^"]+)"/i)?.[1];

    assert.ok(nonce);
    assert.ok(policy.includes(`'nonce-${nonce}'`));
    const stylesheet = html.match(/href="([^"]+\.css)"/)?.[1];
    const main = html.match(/<script\b[^>]*\bsrc="([^"]*\/main-[^"]+\.js)"/)?.[1];

    assert.ok(stylesheet);
    assert.ok(main?.startsWith(`/app/${locale}/`));
    scripts.add(main);
    const asset = await request(new URL(stylesheet, response.url));

    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), /text\/css/);

    const script = await request(new URL(main, response.url));

    assert.equal(script.status, 200);
    assert.match(script.headers.get('content-type'), /(?:javascript|ecmascript)/);
  }

  assert.equal(scripts.size, 1);
  const manifest = await request(`/app/${locale}/ngsw.json`);

  assert.equal(manifest.status, 200);
  const worker = await readJson(manifest, 'Angular worker manifest');

  assert.equal(worker.index, `/app/${locale}/index.csr.html`);
  assert.equal(worker.dataGroups.length, 0);
  assert.ok(Object.keys(worker.hashTable).every((path) => path.startsWith(`/app/${locale}/`)));
}

const missingApi = await request('/api/missing', { target: vaultOrigin });

assert.equal(missingApi.status, 404);
const missingApiBody = await readJson(missingApi, 'missing API route');

assert.deepEqual(missingApiBody, { error: 'not_found' });
const missingApplication = await request('/app/en/missing');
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
