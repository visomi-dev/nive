import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import * as parser from '@typescript-eslint/parser';
import { Linter } from 'eslint';

import rule from './require-ui-imports.mjs';

const ruleId = 'workspace/require-ui-imports';
const config = {
  files: ['**/*.ts'],
  plugins: { workspace: { rules: { 'require-ui-imports': rule } } },
  rules: { [ruleId]: 'error' },
};

function verify(metadata, { cwd = import.meta.dirname, declarations = '', project } = {}) {
  const linter = new Linter({ cwd });
  const source = `${declarations}\n@Component(${metadata})\nclass Example {}`;
  const filename = join(cwd, 'example.ts');
  const languageOptions = { parser, parserOptions: { project, tsconfigRootDir: cwd } };

  if (project) {
    writeFileSync(filename, source);
  }

  return linter.verify(source, { ...config, languageOptions }, filename);
}

test('accepts matching imports, including aliases and selectors with additional attributes', () => {
  const metadata = `{
    imports: [ActionLink, [Checkbox, Description], NavItem],
    template: \`<a appUI="button">Continue</a>
      <input appUI type="checkbox">
      <p appUI="description">Description</p>
      <button appUI="nav-item">Home</button>\`,
  }`;

  assert.deepEqual(verify(metadata, { declarations: `import { LinkButton as ActionLink } from './ui';` }), []);
});

test('skips bound appUI, unknown selectors, and imports it cannot read', () => {
  assert.deepEqual(verify(`{ imports: [], template: '<button [appUI]="variant">Go</button>' }`), []);
  assert.deepEqual(verify(`{ imports: [], template: '<div appUI="unknown"></div>' }`), []);

  for (const imports of ['imports: uiImports,', 'imports: [...uiImports],']) {
    assert.deepEqual(verify(`{ ${imports} template: '<a appUI="button">Go</a>' }`), []);
  }
});

test('skips an imports array containing a bundle that would require resolving its contents', (context) => {
  const cwd = mkdtempSync(join(tmpdir(), 'require-ui-imports-'));

  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'tsconfig.json'), '{ "files": ["example.ts"] }');

  const metadata = `{ imports: [uiImports], template: '<a appUI="button">Go</a>' }`;
  const declarations = 'class LinkButton {}\nconst uiImports = [LinkButton] as const;';

  assert.deepEqual(verify(metadata, { cwd, declarations, project: './tsconfig.json' }), []);
});

test('reports the matching directive missing from an external template', (context) => {
  const cwd = mkdtempSync(join(tmpdir(), 'require-ui-imports-'));

  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'example.html'), '<a appUI="button">Continue</a>');

  const messages = verify("{ imports: [Link], templateUrl: './example.html' }", { cwd });

  assert.equal(messages.length, 1);
  assert.equal(messages[0].ruleId, ruleId);
  assert.match(messages[0].message, /LinkButton.*\.\/example\.html:1:4/);
  assert.deepEqual(verify("{ imports: [LinkButton], templateUrl: './example.html' }", { cwd }), []);
});

test('reports a missing directive in an inline template inside Angular control flow', () => {
  const messages = verify('{ imports: [], template: `@if (visible) { <table appUI></table> }` }');

  assert.equal(messages.length, 1);
  assert.equal(messages[0].ruleId, ruleId);
  assert.match(messages[0].message, /Table.*inline template/);
});

test('reports a component that uses a directive and has no imports', () => {
  const messages = verify(`{ template: '<a appUI="button">Go</a>' }`);

  assert.equal(messages.length, 1);
  assert.match(messages[0].message, /LinkButton/);
});
