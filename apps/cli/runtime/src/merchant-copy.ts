import { maxMerchantLinks } from '@nive/finance';

export const merchantCopy = {
  approval: 'Approve these merchant changes?',
  tools: {
    list: 'List merchants with totals by currency and a separate total for expenses without a merchant. Use scopeId for Household.',
    show: 'Show one merchant with monthly totals, items and linked expenses. Ask for identification numbers only when the person requests them.',
    review:
      'Review suggestions for unlinked expenses in a period. Reasons include a shared identification or matching name. Use scopeId for Household.',
    add: 'Add one merchant to Personal or the selected Household. Reuse the request ID on retry.',
    edit: 'Edit a merchant. Reuse the request ID on retry.',
    archive: 'Archive a merchant after approval. Historical expenses keep their links.',
    restore: 'Restore an archived merchant. Reuse the request ID on retry.',
    merge: 'Review merging a merchant into another in the same space. Approval is required.',
    link: 'Link one expense to an active merchant in the same space.',
    unlink: 'Clear the merchant link on one expense.',
    apply: `Apply up to ${maxMerchantLinks} links or clear entries with null. Multiple expense changes require approval.`,
  },
  errors: {
    merchant_not_found: 'Choose a merchant from this space.',
    merchant_archived: 'Choose an active merchant or restore it first.',
    merchant_expense_required: 'Choose an expense to link to a merchant.',
    merchant_limit: 'This change would exceed the merchant limit.',
    merchant_link_limit: `Choose up to ${maxMerchantLinks} expenses at a time.`,
    merchant_conflict: 'This request ID or merchant is already in use.',
  },
} as const;
