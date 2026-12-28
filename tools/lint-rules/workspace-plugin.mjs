import maxLogicalNesting from './max-logical-nesting.mjs';
import requireUiImports from './require-ui-imports.mjs';
import templateSiblingNewlines from './template-sibling-newlines.mjs';

export const workspacePlugin = {
  rules: {
    'max-logical-nesting': maxLogicalNesting,
    'require-ui-imports': requireUiImports,
    'template-sibling-newlines': templateSiblingNewlines,
  },
};
