import { formatMoney, safeTerminalText } from '@nive/finance';
import type { z } from 'zod';

import { InvalidFinanceInput } from './finance-errors';
import type { financeData } from './finance-protocol';

export function shoppingWriteOperation(command: string, option: (key: string) => string | undefined, itemIds: unknown) {
  switch (command) {
    case 'shopping create':
      return {
        kind: 'create_shopping_list',
        list: { name: option('name'), accountId: option('account'), category: option('category') },
      };
    case 'shopping edit': {
      const action = option('action')?.replaceAll('-', '_');
      const name = option('name');
      const estimateMinor = option('estimate-minor');
      const category = option('category');
      const itemId = option('item');
      const change = {
        action,
        ...(itemId !== undefined && { itemId }),
        ...(action === 'add_item' || action === 'edit_item'
          ? { item: { name, estimateMinor, category } }
          : {
              ...(name !== undefined && { name }),
              ...(estimateMinor !== undefined && { estimateMinor }),
              ...(category !== undefined && { category }),
            }),
      };

      return { kind: 'update_shopping_list', listId: option('id'), change };
    }
    case 'shopping purchase':
      return {
        kind: 'record_purchase',
        listId: option('id'),
        itemIds,
        amountMinor: option('amount-minor'),
        date: option('date'),
        note: option('note'),
      };
    default:
      throw new InvalidFinanceInput('command');
  }
}

export function formatItemCategory({
  effectiveCategory,
  categoryExplicit,
}: {
  effectiveCategory: string;
  categoryExplicit: boolean;
}) {
  return `${effectiveCategory} (${categoryExplicit ? 'set' : 'automatic'})`;
}

export function formatShopping({
  shoppingLists,
  suggestions,
}: Extract<z.infer<typeof financeData>, { shoppingLists: unknown }>) {
  return [
    ...shoppingLists.flatMap((list) => {
      const money = (amount: string) => `${list.currency} ${formatMoney(amount, list.currency)}`;
      const hasPending = list.pendingItems.length > 0;
      const unpricedCount = list.pendingItems.filter(({ estimateMinor }) => estimateMinor === undefined).length;
      const difference = hasPending && !unpricedCount ? list.estimateDifferenceMinor : null;
      let budget = 'No budget for this period';

      if (list.budget) {
        const { availableMinor, period } = list.budget;
        const position =
          !hasPending && availableMinor.startsWith('-')
            ? `Over budget by ${money(availableMinor.slice(1))}`
            : `${money(availableMinor)} available`;

        budget = `${position} (${period.start} to ${period.end})`;
      }

      const items = (entries: typeof list.pendingItems) =>
        entries.map((item) =>
          [
            item.id,
            safeTerminalText(item.name),
            item.estimateMinor && money(item.estimateMinor),
            formatItemCategory(item),
          ]
            .filter(Boolean)
            .join(' · '),
        );
      let comparison = '';

      if (difference?.startsWith('-')) {
        comparison = ` · Estimate under by ${money(difference.slice(1))}`;
      } else if (difference && difference !== '0') {
        comparison = ` · Estimate over by ${money(difference)}`;
      }

      const estimate = unpricedCount
        ? `${unpricedCount} ${unpricedCount === 1 ? 'item has' : 'items have'} no estimate`
        : `Estimated ${money(list.estimateMinor)}`;

      return [
        `${list.id} · ${safeTerminalText(list.name)}${list.archived ? ' (archived)' : ''}`,
        `${safeTerminalText(list.accountName)} · ${safeTerminalText(list.category)}`,
        hasPending ? `${estimate} · ${budget}${comparison}` : budget,
        ...items(list.pendingItems),
        ...list.purchases.flatMap(({ movement: { id, movement }, items: purchased }) => [
          `Purchase · ${movement.date} · ${money(movement.amountMinor)} · ${id}`,
          ...items(purchased),
        ]),
      ];
    }),
    ...(shoppingLists.length ? [] : ['No shopping lists.']),
    ...(suggestions.length ? ['Item suggestions'] : []),
    ...suggestions.map(({ name, currency, estimateMinor }) =>
      [safeTerminalText(name), estimateMinor && `${currency} ${formatMoney(estimateMinor, currency)}`]
        .filter(Boolean)
        .join(' · '),
    ),
  ].join('\n');
}
