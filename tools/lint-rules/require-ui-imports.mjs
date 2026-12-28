import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import {
  createCssSelectorFromNode,
  CssSelector,
  parseTemplate,
  SelectorMatcher,
  TmplAstElement,
  TmplAstRecursiveVisitor,
  TmplAstTemplate,
  tmplAstVisitAll,
} from '@angular/compiler';
import { parse } from '@typescript-eslint/parser';

const uiDirectory = new URL('../../libs/web/frontend/angular/src/ui/', import.meta.url);

let uiSelectors;

function decoratorMetadata(decorator, name) {
  const { expression } = decorator;

  return expression.type === 'CallExpression' && expression.callee.name === name ? expression.arguments[0] : undefined;
}

function property(metadata, name) {
  if (metadata?.type === 'ObjectExpression') {
    return metadata.properties.findLast(
      (entry) => entry.type === 'Property' && !entry.computed && (entry.key.name ?? entry.key.value) === name,
    )?.value;
  }
}

function staticString(node) {
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }

  return typeof node?.value === 'string' ? node.value : undefined;
}

function isImportBundle(node, services) {
  const checker = services.program?.getTypeChecker();

  if (!checker) {
    return false;
  }

  const type = services.getTypeAtLocation(node);

  return checker.isArrayType(type) || checker.isTupleType(type);
}

function importNames(node, services) {
  if (node?.type === 'Identifier' && !isImportBundle(node, services)) {
    return [node.name];
  }

  if (node?.type !== 'ArrayExpression') {
    return;
  }

  const entries = node.elements.map((element) => importNames(element, services));

  return entries.every(Boolean) ? entries.flat() : undefined;
}

function readUiSelectors() {
  const matcher = new SelectorMatcher();

  for (const file of globSync('**/*.ts', { cwd: uiDirectory, exclude: ['**/*.spec.ts'] })) {
    const { body } = parse(readFileSync(new URL(file, uiDirectory), 'utf8'));

    for (const { declaration } of body) {
      const metadata = declaration?.decorators?.map((decorator) => decoratorMetadata(decorator, 'Directive'));
      const selector = staticString(property(metadata?.find(Boolean), 'selector'));

      if (selector) {
        const selectors = CssSelector.parse(selector).filter(({ attrs }) =>
          attrs.some((attribute, index) => index % 2 === 0 && attribute === 'appUI'),
        );

        matcher.addSelectables(selectors, declaration.id.name);
      }
    }
  }

  return matcher;
}

class UiAttributeVisitor extends TmplAstRecursiveVisitor {
  constructor(check) {
    super();

    this.check = check;
  }

  visit(node) {
    if (node instanceof TmplAstElement || node instanceof TmplAstTemplate) {
      const attribute = node.attributes.find(({ name }) => name === 'appUI');

      if (attribute) {
        this.check(node, attribute);
      }
    }

    node.visit(this);
  }
}

export default {
  meta: {
    type: 'problem',
    docs: { description: 'Require UI directives used by static appUI attributes in component imports.' },
    schema: [],
    messages: {
      missingImport: 'Add {{directive}} to the component imports for appUI at {{template}}:{{line}}:{{column}}.',
    },
  },
  create(context) {
    const aliases = new Map(
      context.sourceCode.ast.body
        .filter((node) => node.type === 'ImportDeclaration')
        .flatMap((node) => node.specifiers)
        .filter((node) => node.type === 'ImportSpecifier')
        .map(({ imported, local }) => [local.name, imported.name ?? imported.value]),
    );

    return {
      'ClassDeclaration > Decorator'(decorator) {
        const metadata = decoratorMetadata(decorator, 'Component');

        if (!metadata) {
          return;
        }

        const imports = property(metadata, 'imports');

        if (imports && imports.type !== 'ArrayExpression') {
          return;
        }

        const names = imports ? importNames(imports, context.sourceCode.parserServices) : [];

        if (!names) {
          return;
        }

        const templateUrl = property(metadata, 'templateUrl');
        const templateNode = templateUrl ?? property(metadata, 'template');
        const source = staticString(templateNode);

        if (!source) {
          return;
        }

        const filename = templateUrl ? resolve(dirname(context.physicalFilename), source) : context.physicalFilename;

        if (templateUrl && !existsSync(filename)) {
          return;
        }

        const html = templateUrl ? readFileSync(filename, 'utf8') : source;

        if (!html.includes('appUI')) {
          return;
        }

        const imported = new Set(names.map((name) => aliases.get(name) ?? name));
        const matcher = (uiSelectors ??= readUiSelectors());
        const visitor = new UiAttributeVisitor((element, attribute) => {
          matcher.match(createCssSelectorFromNode(element), (_selector, directive) => {
            if (imported.has(directive)) {
              return;
            }

            const { line, col } = attribute.sourceSpan.start;

            context.report({
              node: templateNode,
              messageId: 'missingImport',
              data: { directive, template: templateUrl ? source : 'inline template', line: line + 1, column: col + 1 },
            });
          });
        });

        tmplAstVisitAll(visitor, parseTemplate(html, filename).nodes);
      },
    };
  },
};
