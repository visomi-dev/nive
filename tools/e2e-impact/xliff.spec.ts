import { describe, expect, test } from 'vitest';

import type { Snapshot } from './import-graph';
import { planSelection } from './impact';

const sourceCatalog = 'apps/web/app/src/locales/messages.xlf';
const localized = 'apps/web/app/auth/src/locales/messages.es.xlf';
const signInSource = 'apps/web/app/auth/src/app/auth/passkeys/sign-in/sign-in.html';
const financeSource = 'apps/web/app/src/app/finance/personal/import-review/import-review.html';

function snapshot(contents: Record<string, string>): Snapshot {
  return { files: Object.keys(contents), read: (file) => contents[file] };
}

function catalog(body: string): string {
  return `<xliff version="1.2" xmlns="urn:oasis:names:tc:xliff:document:1.2"><file><body>${body}</body></file></xliff>`;
}

function unit(id: string, body: string, file?: string): string {
  const context = file ? `<context-group><context context-type="sourcefile">${file}</context></context-group>` : '';

  return `<trans-unit id="${id}">${body}${context}</trans-unit>`;
}

function translate(file: string, before: Snapshot, after: Snapshot) {
  return planSelection([file], false, { before, after, graphs: () => [] });
}

describe('XLIFF impact', () => {
  test('maps changed, added and removed units using both revisions and ignores location-only changes', () => {
    const inline = '<x id="START_TAG"/> text <x id="END_TAG"/>';
    const oldUnit = unit('renamed', `<source>${inline}</source>`, signInSource);
    const nextUnit = unit('renamed', `<source>${inline} changed</source>`, financeSource);
    const added = unit('added', '<source>A &amp; B</source>', financeSource);
    const removed = unit('removed', '<source>Removed</source>', signInSource);
    const unchanged = unit('unchanged', '<source>Untouched</source>');
    const before = snapshot({ [sourceCatalog]: catalog(oldUnit + removed + unchanged) });
    const after = snapshot({
      [sourceCatalog]: catalog(
        added +
          nextUnit +
          unchanged.replace('</trans-unit>', '<context context-type="linenumber">11</context></trans-unit>'),
      ),
    });
    const plan = translate(sourceCatalog, before, after);

    expect(plan.full).toBe(false);
    expect([...plan.tags].sort()).toEqual(['@personal-import', '@sign-in']);
    expect(plan.reasons).toEqual(
      expect.arrayContaining([
        expect.stringContaining('translation unit renamed'),
        expect.stringContaining('translation unit added'),
        expect.stringContaining('translation unit removed'),
      ]),
    );
    expect(plan.reasons.every((reason) => !reason.includes('unchanged'))).toBe(true);
  });

  test('uses same-revision canonical locations when translated targets omit them', () => {
    const before = snapshot({
      'apps/web/app/auth/src/locales/messages.xlf': catalog(unit('title', '<source>Title</source>', signInSource)),
      [localized]: catalog(unit('title', '<source>Title</source><target>Título</target>')),
    });
    const after = snapshot({
      [sourceCatalog]: catalog(unit('title', '<source>Title</source>', financeSource)),
      [localized]: catalog(unit('title', '<source>Title</source><target>Otro título</target>')),
    });
    const plan = translate(localized, before, after);

    expect(plan.full).toBe(false);
    expect([...plan.tags].sort()).toEqual(['@personal-import', '@sign-in']);
  });

  test.each([
    ['<xliff><wrong></xliff>', 'invalid XLIFF'],
    [catalog(unit('missing-context', '<source>Title</source>')), 'no sourcefile context'],
  ])('falls back for %s', (xml, reason) => {
    const plan = translate(localized, snapshot({}), snapshot({ [localized]: xml }));

    expect(plan.full).toBe(true);
    expect(plan.reasons.join(' ')).toContain(reason);
  });
});
