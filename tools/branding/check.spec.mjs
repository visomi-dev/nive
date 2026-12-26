import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { checkBimiSvg, checkBrand, checkPng, checkPublicCertificate, checkRetention } from './check.mjs';

const read = async () => Buffer.from('synthetic original');

const readReplacement = async () => Buffer.from('synthetic replacement');

const svg = await readFile(new URL('../../assets/brand/bimi/v1/nive.svg', import.meta.url), 'utf8');

test('the complete public allowlist contains valid email and BIMI derivatives', checkBrand);

test('BIMI backgrounds use one full-size opaque solid color', () => {
  const background = '<rect width="512" height="512" fill="#ffffff"/>';

  checkBimiSvg(svg);
  checkBimiSvg(svg.replace(background, '<rect fill="#173f30" height="512" width="512" />'));

  for (const replacement of [
    '',
    background + background,
    background.replace('width="512"', 'width="511"'),
    background.replace('#ffffff', 'none'),
    background.replace('#ffffff', '#ffffff80'),
    background.replace('#ffffff', 'url(#gradient)'),
    background.replace('/>', ' opacity="0.5"/>'),
    background.replace('/>', ' fill-opacity="0.5"/>'),
    background.replace('/>', ' x="1"/>'),
    background.replace('/>', ' rx="12"/>'),
    background.replace('/>', ' transform="scale(0.5)"/>'),
    `<g>${background}</g>`,
  ]) {
    assert.throws(() => checkBimiSvg(svg.replace(background, replacement)));
  }
  assert.throws(() => checkBimiSvg(svg.replace('<svg ', '<svg opacity="0.5" ')));
});

test('BIMI derivatives reject active or external content and unsupported profiles', () => {
  for (const unsafe of [
    svg.replace('<path', '<script>synthetic()</script><path'),
    svg.replace('<path', '<image href="https://example.test/pixel"/><path'),
    svg.replace('tiny-ps', 'full'),
    svg.replace('width="512"', 'width="100%"'),
    svg.replace('<path', '<path onclick="synthetic()"'),
    `<!DOCTYPE svg>${svg}`,
  ]) {
    assert.throws(() => checkBimiSvg(unsafe));
  }
});

test('email derivatives reject another format or unexpected dimensions', async () => {
  const bytes = await readFile(new URL('../../assets/brand/email/v1/nive.png', import.meta.url));
  const changed = Buffer.from(bytes);

  changed.writeUInt32BE(1, 16);
  assert.throws(() => checkPng(changed));
  assert.throws(() => checkPng(Buffer.from(svg)));
});

test('published URLs cannot be removed or reused for different bytes', async () => {
  const previous = { files: ['email/v1/logo.png'] };

  await checkRetention(previous, { files: [...previous.files, 'email/v2/logo.png'] }, read, read);

  await assert.rejects(checkRetention(previous, { files: [] }, read, read), /remain in the allowlist/);

  await assert.rejects(checkRetention(previous, previous, read, readReplacement), /cannot change/);
});

test('public certificate assets cannot contain private keys or arbitrary PEM content', () => {
  assert.throws(() => checkPublicCertificate('-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----'));
  assert.throws(() => checkPublicCertificate('-----BEGIN CERTIFICATE-----\nsynthetic\n-----END CERTIFICATE-----'));
});
