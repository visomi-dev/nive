import { isBuiltin } from 'node:module';
import { dirname, isAbsolute, matchesGlob, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { parseTemplate } from 'astro-eslint-parser';
import * as ts from 'typescript';

import { globalEntrypoints, sourceRoots, suites } from './map';

type ParseAstro = typeof parseTemplate;

export type Snapshot = {
  files: readonly string[];
  read: (file: string) => string | undefined;
  preload?: (files: string[]) => void;
};

type Reference = {
  name: string | undefined;
  kind: 'module' | 'lazy' | 'route' | 'resource';
  bindings?: string[];
  fileUrl?: boolean;
};
type Edge = { importer: string; route: boolean };
type Reexport = { module: string; binding: string };
type ScriptModule = { references: Reference[]; exports: Map<string, Reexport | null>; hasSideEffectImport: boolean };

export type ImportGraph = {
  files: ReadonlySet<string>;
  importers: ReadonlyMap<string, Edge[]>;
  barrelImporters: ReadonlyMap<string, Edge[]>;
  uncertainties: ReadonlyMap<string, string>;
  unknownTarget: string | undefined;
  unreadable: string | undefined;
};

const script = /\.[cm]?[jt]sx?$/;
const unitTest = /\.(spec|test)\.[cm]?[jt]sx?$/;
// The e2e-local target runs its own config and entry point outside the CI suites.
const localPlaywright = 'apps/web/app-e2e/{playwright.local.config.mts,local/**}';
// These dispatch to compiled applications at runtime behind the Nx project gate.
const compiledLoaders = [
  'apps/web/gateway/src/{api,application,realtime,site}-module.ts',
  'apps/web/realtime/src/main.ts',
];
// Child Node processes load these sources through --import or --require.
const preloadedModules: Readonly<Record<string, string>> = {
  'apps/web/app-e2e/auth/support/runtime.ts': './runtime-network.ts',
  'apps/web/app-e2e/auth/runtime-login.auth.spec.ts': '../../../../libs/development/testing/src/loopback-origins.cjs',
};

function isPlaywrightFile(file: string): boolean {
  return suites.some(({ root, testDir }) => file.startsWith(`${root}/${testDir}/`));
}

export function isTestSpec(file: string): boolean {
  return unitTest.test(file);
}

export function isPlaywrightSpec(file: string): boolean {
  return isTestSpec(file) && isPlaywrightFile(file);
}

export function isTestOnlyCandidate(file: string): boolean {
  if (isPlaywrightFile(file)) {
    return false;
  }

  if (matchesGlob(file, '{apps,libs}/**/tests/**')) {
    return true;
  }

  if (!isTestSpec(file)) {
    return false;
  }

  return sourceRoots.some((root) => file.startsWith(root)) || globalEntrypoints.some((glob) => matchesGlob(file, glob));
}

function canImport(file: string): boolean {
  return script.test(file) || file.endsWith('.astro');
}

function literal(node: ts.Node | undefined): string | undefined {
  return node && ts.isStringLiteralLike(node) ? node.text : undefined;
}

function isImportMetaUrl(node: ts.Expression | undefined): boolean {
  return Boolean(
    node &&
    ts.isPropertyAccessExpression(node) &&
    node.name.text === 'url' &&
    ts.isMetaProperty(node.expression) &&
    node.expression.keywordToken === ts.SyntaxKind.ImportKeyword,
  );
}

function importUrl(argument: ts.Expression | undefined): string | undefined {
  const url =
    argument && ts.isPropertyAccessExpression(argument) && argument.name.text === 'href'
      ? argument.expression
      : argument;

  if (!url || !ts.isNewExpression(url) || !ts.isIdentifier(url.expression) || url.expression.text !== 'URL') {
    return undefined;
  }

  const [path, base] = url.arguments ?? [];

  return url.arguments?.length === 2 && isImportMetaUrl(base) ? literal(path) : undefined;
}

function isRouteMount(call: ts.CallExpression): boolean {
  let parent: ts.Node = call.parent;

  // A route loader can chain .then() to take a named export.
  while (ts.isPropertyAccessExpression(parent) || ts.isCallExpression(parent)) {
    parent = parent.parent;
  }

  return (
    ts.isArrowFunction(parent) &&
    ts.isPropertyAssignment(parent.parent) &&
    ['loadComponent', 'loadChildren'].includes(parent.parent.name.getText())
  );
}

function importedBindings(clause: ts.ImportClause): [local: string, imported: string][] {
  const bindings: [string, string][] = clause.name ? [[clause.name.text, 'default']] : [];
  const named = clause.namedBindings;

  if (named && ts.isNamedImports(named)) {
    for (const specifier of named.elements) {
      if (!specifier.isTypeOnly) {
        bindings.push([specifier.name.text, (specifier.propertyName ?? specifier.name).text]);
      }
    }
  }

  return bindings;
}

function importReference(node: ts.ImportDeclaration): Reference | undefined {
  const name = literal(node.moduleSpecifier);
  const clause = node.importClause;

  if (clause?.phaseModifier === ts.SyntaxKind.TypeKeyword) {
    return undefined;
  }

  const named = clause?.namedBindings;

  if (!clause || (named && ts.isNamespaceImport(named))) {
    return { name, kind: 'module' };
  }

  const bindings = importedBindings(clause).map(([, imported]) => imported);

  // An explicitly empty import still evaluates the module.
  return bindings.length || !named?.elements.length ? { name, kind: 'module', bindings } : undefined;
}

function exportReference(node: ts.ExportDeclaration): Reference | undefined {
  if (!node.moduleSpecifier || node.isTypeOnly) {
    return undefined;
  }

  const name = literal(node.moduleSpecifier);
  const clause = node.exportClause;

  if (!clause || !ts.isNamedExports(clause)) {
    return { name, kind: 'module' };
  }

  const bindings = clause.elements
    .filter(({ isTypeOnly }) => !isTypeOnly)
    .map(({ propertyName, name: exported }) => (propertyName ?? exported).text);

  return bindings.length || !clause.elements.length ? { name, kind: 'module', bindings } : undefined;
}

function isInheritedApiLoad(call: ts.CallExpression): boolean {
  const [argument] = call.arguments;

  if (
    call.getSourceFile().fileName !== 'apps/web/api/e2e/inherited-authentication.e2e.spec.ts' ||
    call.arguments.length !== 1 ||
    !argument ||
    !ts.isCallExpression(argument)
  ) {
    return false;
  }

  const [directory, path] = argument.arguments;

  // The spec uses the compiled API, which its Nx e2e target builds before running.
  return (
    argument.arguments.length === 2 &&
    argument.expression.getText() === 'resolve' &&
    directory?.getText() === '__dirname' &&
    literal(path) === '../../../../dist/apps/web/api/app'
  );
}

function moduleReference(node: ts.Node): Reference | undefined {
  if (ts.isImportDeclaration(node)) {
    return importReference(node);
  }

  if (ts.isExportDeclaration(node)) {
    return exportReference(node);
  }

  if (ts.isExternalModuleReference(node) && !(ts.isImportEqualsDeclaration(node.parent) && node.parent.isTypeOnly)) {
    return { name: literal(node.expression), kind: 'module' };
  }

  if (ts.isCallExpression(node)) {
    const expression = node.expression;

    if (expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments;
      const url = importUrl(argument);

      return {
        name: url ?? literal(argument),
        kind: isRouteMount(node) ? 'route' : 'lazy',
        fileUrl: url !== undefined,
      };
    }

    if (ts.isIdentifier(expression) && expression.text === 'require') {
      return isInheritedApiLoad(node) ? undefined : { name: literal(node.arguments[0]), kind: 'module' };
    }

    if (ts.isPropertyAccessExpression(expression) && /^import\.meta\.glob(?:Eager)?$/.test(expression.getText())) {
      return { name: undefined, kind: 'lazy' };
    }
  }

  return undefined;
}

function componentResources(node: ts.Node): Reference[] {
  if (!ts.isPropertyAssignment(node) && !ts.isShorthandPropertyAssignment(node)) {
    return [];
  }

  const key = ts.isStringLiteral(node.name) ? node.name.text : node.name.getText();

  if (!['templateUrl', 'styleUrl', 'styleUrls'].includes(key)) {
    return [];
  }

  if (ts.isShorthandPropertyAssignment(node)) {
    return [{ name: undefined, kind: 'resource' }];
  }

  if (key === 'styleUrls') {
    const urls = ts.isArrayLiteralExpression(node.initializer) ? node.initializer.elements.map(literal) : [undefined];

    return urls.map((name) => ({ name, kind: 'resource' }));
  }

  return [{ name: literal(node.initializer), kind: 'resource' }];
}

function localExports(statement: ts.Statement): string[] {
  if (ts.isExportAssignment(statement)) {
    return statement.isExportEquals ? [] : ['default'];
  }

  const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;

  if (!modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)) {
    return [];
  }

  if (modifiers.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword)) {
    return ['default'];
  }

  function bindingNames(name: ts.BindingName): string[] {
    return ts.isIdentifier(name)
      ? [name.text]
      : name.elements.flatMap((element) => (ts.isBindingElement(element) ? bindingNames(element.name) : []));
  }

  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap(({ name }) => bindingNames(name));
  }

  return ts.isDeclarationStatement(statement) && statement.name && ts.isIdentifier(statement.name)
    ? [statement.name.text]
    : [];
}

function scriptImports(source: ts.SourceFile): Map<string, Reexport> {
  const imports = new Map<string, Reexport>();

  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) {
      continue;
    }

    const clause = statement.importClause;
    const module = literal(statement.moduleSpecifier);

    if (!clause || !module || clause.phaseModifier === ts.SyntaxKind.TypeKeyword) {
      continue;
    }

    for (const [local, binding] of importedBindings(clause)) {
      imports.set(local, { module, binding });
    }
  }

  return imports;
}

function scriptExports(source: ts.SourceFile): ScriptModule['exports'] {
  const imports = scriptImports(source);
  const exports: ScriptModule['exports'] = new Map();

  for (const statement of source.statements) {
    for (const name of localExports(statement)) {
      exports.set(name, null);
    }

    if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) {
      continue;
    }

    const clause = statement.exportClause;

    if (!clause || !ts.isNamedExports(clause)) {
      continue;
    }

    const module = literal(statement.moduleSpecifier);

    for (const item of clause.elements.filter(({ isTypeOnly }) => !isTypeOnly)) {
      const binding = (item.propertyName ?? item.name).text;

      exports.set(item.name.text, module ? { module, binding } : (imports.get(binding) ?? null));
    }
  }

  return exports;
}

function scriptModule(file: string, text: string): ScriptModule {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true) as ts.SourceFile & {
    parseDiagnostics: readonly ts.Diagnostic[];
  };

  if (source.parseDiagnostics.length) {
    throw new Error('invalid TypeScript or JavaScript syntax');
  }

  const references: Reference[] = source.referencedFiles.map(({ fileName }) => ({ name: fileName, kind: 'resource' }));

  function visit(node: ts.Node): void {
    const reference = moduleReference(node);

    if (reference) {
      references.push(reference);
    }

    references.push(...componentResources(node));
    ts.forEachChild(node, visit);
  }

  visit(source);

  const hasSideEffectImport = source.statements.some(
    (statement) => ts.isImportDeclaration(statement) && !statement.importClause,
  );

  return { references, exports: scriptExports(source), hasSideEffectImport };
}

function astroReferences(parseAstro: ParseAstro, text: string): Reference[] {
  const { result, walk } = parseAstro(text);
  const references: Reference[] = [];

  // Includes imports from frontmatter, expressions, and script blocks.
  walk(result.ast, (entry) => {
    const node = entry as typeof entry & { source?: unknown };

    if (
      !node.source ||
      typeof node.type !== 'string' ||
      !/^(?:ImportExpression|(?:Import|Export(?:Named|All))Declaration)$/.test(node.type)
    ) {
      return;
    }

    const statement = ts.createSourceFile('inline.ts', text.slice(node.start, node.end), ts.ScriptTarget.Latest, true)
      .statements[0];
    const reference =
      statement && moduleReference(ts.isExpressionStatement(statement) ? statement.expression : statement);

    if (reference) {
      references.push(reference);
    }
  });

  return references;
}

function isInstalled(path: string): boolean {
  return path.split(sep).includes('node_modules');
}

function moduleResolver(root: string, snapshot: Snapshot, files: ReadonlySet<string>) {
  const { config, error } = ts.parseConfigFileTextToJson(
    'tsconfig.base.json',
    snapshot.read('tsconfig.base.json') ?? '',
  );

  if (error || !config?.compilerOptions) {
    throw new Error('cannot read tsconfig.base.json');
  }

  const { options, errors } = ts.convertCompilerOptionsFromJson(config.compilerOptions, root);

  if (errors.length) {
    throw new Error('cannot read compiler options from tsconfig.base.json');
  }

  const localPath = (path: string) => relative(root, path).split(sep).join('/');
  const host: ts.ModuleResolutionHost = {
    getCurrentDirectory: () => root,
    fileExists: (path) => files.has(localPath(path)) || (isInstalled(path) && ts.sys.fileExists(path)),
    readFile: (path) => (isInstalled(path) ? ts.sys.readFile(path) : snapshot.read(localPath(path))),
  };
  const cache = ts.createModuleResolutionCache(root, (path) => path, options);

  return (importer: string, name: string, kind: Reference['kind'], fileUrl = false): string | undefined => {
    const absolute = resolve(root, importer);

    if (fileUrl) {
      const url = new URL(name, pathToFileURL(absolute));

      return url.protocol === 'file:' ? localPath(fileURLToPath(url)) : undefined;
    }

    const direct = localPath(resolve(dirname(absolute), name.split('?')[0]));
    const relativeModule = name.startsWith('.') || isAbsolute(name);

    if (kind === 'resource' || (relativeModule && files.has(direct))) {
      return direct;
    }

    const resolved = ts.resolveModuleName(name, absolute, options, host, cache).resolvedModule?.resolvedFileName;

    return resolved && localPath(resolved);
  };
}

export function buildImportGraph(root: string, snapshot: Snapshot, parseAstro?: ParseAstro): ImportGraph {
  const files = new Set(snapshot.files);
  const importers = new Map<string, Edge[]>();
  const barrelImporters = new Map<string, Edge[]>();
  const uncertainties = new Map<string, string>();
  const resolveDependency = moduleResolver(root, snapshot, files);
  const modules = new Map<string, ScriptModule | undefined>();
  const sources = new Set(
    snapshot.files.filter(
      (file) =>
        matchesGlob(file, '{apps,libs}/**') &&
        canImport(file) &&
        !matchesGlob(file, localPlaywright) &&
        !isTestOnlyCandidate(file) &&
        (!isTestSpec(file) || isPlaywrightSpec(file)),
    ),
  );
  let unknownTarget: string | undefined;
  let unreadable: string | undefined;

  snapshot.preload?.([...sources]);

  function readScript(file: string): ScriptModule | undefined {
    if (!modules.has(file) && files.has(file) && script.test(file)) {
      try {
        const contents = snapshot.read(file);

        modules.set(file, contents === undefined ? undefined : scriptModule(file, contents));
      } catch {
        modules.set(file, undefined);
      }
    }

    return modules.get(file);
  }

  function definingFile(
    file: string,
    binding: string,
    barrels: { file: string; binding: string }[],
  ): string | undefined {
    if (barrels.some((hop) => hop.file === file && hop.binding === binding)) {
      return undefined;
    }

    const module = readScript(file);
    const exported = module?.exports.get(binding);

    if (exported === null) {
      return file;
    }

    if (exported && !module?.hasSideEffectImport) {
      barrels.push({ file, binding });
      const target = resolveDependency(file, exported.module, 'module');

      return target && definingFile(target, exported.binding, barrels);
    }

    return undefined;
  }

  function addEdge(edgesByFile: Map<string, Edge[]>, dependency: string, edge: Edge): void {
    const edges = edgesByFile.get(dependency) ?? [];

    edges.push(edge);
    edgesByFile.set(dependency, edges);

    // Follow test modules only when runtime or Playwright code imports them.
    if (canImport(dependency)) {
      sources.add(dependency);
    }
  }

  function linkBindings(dependency: string, bindings: string[] | undefined, edge: Edge): void {
    const definitions = new Set<string>();
    const skippedBarrels = new Set<string>();

    for (const binding of bindings ?? []) {
      const barrels: { file: string; binding: string }[] = [];
      const file = definingFile(dependency, binding, barrels);

      if (!file) {
        addEdge(importers, dependency, edge);

        return;
      }

      definitions.add(file);
      barrels.forEach((barrel) => skippedBarrels.add(barrel.file));
    }

    if (!definitions.size) {
      definitions.add(dependency);
    }

    definitions.forEach((file) => addEdge(importers, file, edge));
    skippedBarrels.forEach((barrel) => addEdge(barrelImporters, barrel, edge));
  }

  function link(importer: string, { name, kind, bindings, fileUrl }: Reference): void {
    if (name === undefined) {
      const detail = kind === 'resource' ? 'computed resource URL' : 'computed import';

      uncertainties.set(importer, detail);

      if (compiledLoaders.every((glob) => !matchesGlob(importer, glob))) {
        unknownTarget ??= `${detail} in ${importer}`;
      }

      return;
    }

    if (!fileUrl && (isBuiltin(name) || name.startsWith('astro:'))) {
      return;
    }

    const dependency = resolveDependency(importer, name, kind, fileUrl);

    if (dependency && files.has(dependency)) {
      linkBindings(dependency, bindings, { importer, route: kind === 'route' });
    } else if (!dependency || !isInstalled(dependency)) {
      uncertainties.set(importer, `unresolved ${kind === 'resource' ? 'resource' : 'import'} ${name}`);
    }
  }

  for (const importer of sources) {
    try {
      const references = importer.endsWith('.astro')
        ? astroReferences(parseAstro!, snapshot.read(importer)!)
        : readScript(importer)?.references;

      if (!references) {
        throw new Error('missing importer');
      }

      for (const reference of references) {
        link(importer, reference);
      }

      const preload = preloadedModules[importer];

      if (preload) {
        link(importer, { name: preload, kind: 'resource' });
      }
    } catch {
      unreadable ??= `cannot parse importer ${importer}`;
    }
  }

  return { files, importers, barrelImporters, uncertainties, unknownTarget, unreadable };
}
