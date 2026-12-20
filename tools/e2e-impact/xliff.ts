import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let parser: DOMParser | undefined;

type Unit = { source: string; target: string | undefined; files: string[] };
export type TranslationChange = { id: string; files: string[] };

export const sourceCatalog = 'apps/web/app/account/src/locales/messages.xlf';
export const translationCatalog = 'apps/web/app/{account,vault}/src/locales/messages*.xlf';

function units(xml: string | undefined): Map<string, Unit> {
  const result = new Map<string, Unit>();

  if (xml === undefined) {
    return result;
  }

  if (xml.includes('<!DOCTYPE')) {
    throw new Error('invalid XLIFF 1.2 document');
  }

  if (!parser) {
    // jsdom is already a workspace dependency for DOM tests. Use its XML parser for validation.
    const { JSDOM } = require('jsdom') as { JSDOM: new () => { window: { DOMParser: typeof DOMParser } } };
    const { window } = new JSDOM();

    parser = new window.DOMParser();
  }

  const document = parser.parseFromString(xml, 'application/xml');
  const root = document.documentElement;

  if (root.localName !== 'xliff' || root.getAttribute('version') !== '1.2') {
    throw new Error('invalid XLIFF 1.2 document');
  }

  const bodies = [...root.getElementsByTagNameNS(root.namespaceURI, 'body')].filter(
    (body) => body.parentElement?.localName === 'file',
  );

  if (!bodies.length) {
    throw new Error('invalid XLIFF 1.2 body');
  }

  const translationUnits = bodies.flatMap((body) => [...body.getElementsByTagNameNS(root.namespaceURI, 'trans-unit')]);

  for (const unit of translationUnits) {
    const id = unit.getAttribute('id');
    const children = [...unit.children];
    const source = children.filter((element) => element.localName === 'source');
    const target = children.filter((element) => element.localName === 'target');

    if (!id || result.has(id) || source.length !== 1 || target.length > 1) {
      throw new Error('invalid or duplicate XLIFF trans-unit');
    }

    const files = [...unit.getElementsByTagNameNS(root.namespaceURI, 'context')]
      .filter((context) => context.getAttribute('context-type') === 'sourcefile')
      .map((context) => context.textContent.trim())
      .filter(Boolean);

    result.set(id, { source: source[0].innerHTML, target: target[0]?.innerHTML, files });
  }

  return result;
}

// Localized catalogs may omit locations. Join against the extraction at the same revision.
function locations(canonical?: () => string | undefined) {
  let source: Map<string, Unit> | undefined;

  return (id: string, unit: Unit | undefined): string[] => {
    if (!unit || unit.files.length || !canonical) {
      return unit?.files ?? [];
    }

    source ??= units(canonical());

    return source.get(id)?.files ?? [];
  };
}

export function changedTranslations(
  before: string | undefined,
  after: string | undefined,
  canonicalBefore?: () => string | undefined,
  canonicalAfter?: () => string | undefined,
): TranslationChange[] {
  if (before === undefined && after === undefined) {
    throw new Error('XLIFF missing from both snapshots');
  }

  const oldUnits = units(before);
  const newUnits = units(after);
  const oldLocations = locations(canonicalBefore);
  const newLocations = locations(canonicalAfter);
  const changes: TranslationChange[] = [];

  for (const id of new Set([...oldUnits.keys(), ...newUnits.keys()])) {
    const old = oldUnits.get(id);
    const next = newUnits.get(id);

    if (old?.source !== next?.source || old?.target !== next?.target) {
      const files = new Set([...oldLocations(id, old), ...newLocations(id, next)]);

      changes.push({ id, files: [...files].sort() });
    }
  }

  return changes;
}
